import test from 'node:test';
import assert from 'node:assert/strict';

import { diffLines, unifiedLineDiff } from './line-diff.mjs';

const text = (...lines) => lines.map((line) => `${line}\n`).join('');

/** Applies a unified diff to `oldText`; throws when a hunk does not fit. */
function applyDiff(oldText, diff) {
  if (diff === '') return oldText;
  const source = oldText.match(/[^\n]*\n|[^\n]+$/g) || [];
  const out = [];
  let at = 0;
  const rows = diff.split('\n');
  assert.equal(rows.pop(), '', 'a diff ends with a line end');
  assert.match(rows[0], /^--- /);
  assert.match(rows[1], /^\+\+\+ /);
  let lastOp = '';
  for (const row of rows.slice(2)) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/.exec(row);
    if (hunk) {
      const start = Number(hunk[1]) - (hunk[2] === '0' ? 0 : 1);
      assert.ok(start >= at, 'hunks go forward');
      while (at < start) out.push(source[at++]);
      continue;
    }
    if (row === '\\ No newline at end of file') {
      if (lastOp === '+' || lastOp === ' ') out[out.length - 1] = out[out.length - 1].replace(/\n$/, '');
      continue;
    }
    const op = row[0];
    const line = `${row.slice(1)}\n`;
    lastOp = op;
    if (op === '+') out.push(line);
    else {
      assert.equal(source[at].replace(/\n$/, ''), row.slice(1), `the diff's line fits the old text at ${at + 1}`);
      if (op === ' ') out.push(source[at]);
      at += 1;
    }
  }
  while (at < source.length) out.push(source[at++]);
  return out.join('');
}

test('equal texts have no diff', () => {
  assert.equal(unifiedLineDiff('', ''), '');
  assert.equal(unifiedLineDiff(text('a', 'b'), text('a', 'b')), '');
});

test('one changed line with three lines of context', () => {
  const before = text('one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine');
  const after = text('one', 'two', 'three', 'four', 'FIVE', 'six', 'seven', 'eight', 'nine');
  assert.equal(unifiedLineDiff(before, after, { oldLabel: 'demo (revision 1)', newLabel: 'demo (revision 2)' }), text(
    '--- demo (revision 1)',
    '+++ demo (revision 2)',
    '@@ -2,7 +2,7 @@',
    ' two',
    ' three',
    ' four',
    '-five',
    '+FIVE',
    ' six',
    ' seven',
    ' eight',
  ));
});

test('changes far apart are separate hunks; close ones share one', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const changed = [...lines];
  changed[2] = 'changed 3';
  changed[5] = 'changed 6';
  changed[24] = 'changed 25';
  const diff = unifiedLineDiff(text(...lines), text(...changed));
  assert.deepEqual(diff.split('\n').filter((row) => row.startsWith('@@')), ['@@ -1,9 +1,9 @@', '@@ -22,7 +22,7 @@']);
  assert.equal(applyDiff(text(...lines), diff), text(...changed));
});

test('a new text, an emptied text, added and removed ends', () => {
  assert.equal(unifiedLineDiff('', text('a', 'b')), text('--- a', '+++ b', '@@ -0,0 +1,2 @@', '+a', '+b'));
  assert.equal(unifiedLineDiff(text('a', 'b'), ''), text('--- a', '+++ b', '@@ -1,2 +0,0 @@', '-a', '-b'));
  assert.equal(unifiedLineDiff(text('a'), text('a', 'b')), text('--- a', '+++ b', '@@ -1 +1,2 @@', ' a', '+b'));
  assert.equal(unifiedLineDiff(text('a', 'b'), text('b')), text('--- a', '+++ b', '@@ -1,2 +1 @@', '-a', ' b'));
});

test('a missing line end at the end of a text is told', () => {
  assert.equal(unifiedLineDiff('a\nb', 'a\nb\n'), text('--- a', '+++ b', '@@ -1,2 +1,2 @@', ' a', '-b', '\\ No newline at end of file', '+b'));
  assert.equal(unifiedLineDiff('a\nb\n', 'a\nc'), text('--- a', '+++ b', '@@ -1,2 +1,2 @@', ' a', '-b', '+c', '\\ No newline at end of file'));
});

test('the steps are a longest common subsequence', () => {
  const ops = diffLines(['a', 'b', 'c', 'a', 'b', 'b', 'a'], ['c', 'b', 'a', 'b', 'a', 'c']);
  assert.equal(ops.filter((step) => step.op === ' ').length, 4);
  assert.deepEqual(ops.filter((step) => step.op !== '+').map((step) => step.line), ['a', 'b', 'c', 'a', 'b', 'b', 'a']);
  assert.deepEqual(ops.filter((step) => step.op !== '-').map((step) => step.line), ['c', 'b', 'a', 'b', 'a', 'c']);
  // Moving a block keeps the larger part.
  const moved = diffLines(['x', '1', '2', '3', '4'], ['1', '2', '3', '4', 'x']);
  assert.deepEqual(moved.map((step) => step.op).join(''), '-    +');
});

test('generated texts: applying the diff to the old text gives the new one', () => {
  let seed = 4711;
  const next = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const make = () => {
    const body = Array.from({ length: next(40) }, () => `row ${next(6)}`).join('\n');
    return body && next(3) ? `${body}\n` : body;
  };
  for (let round = 0; round < 400; round += 1) {
    const before = make();
    let after = make();
    if (next(2)) {
      // A light edit of the old text instead of an unrelated one.
      const rows = before.split('\n');
      rows.splice(next(rows.length + 1), next(3), ...Array.from({ length: next(3) }, () => `new ${next(4)}`));
      after = rows.join('\n');
    }
    for (const context of [0, 1, 3]) {
      const diff = unifiedLineDiff(before, after, { context });
      assert.equal(applyDiff(before, diff), after, `context ${context}\n--- before\n${before}\n--- after\n${after}\n--- diff\n${diff}`);
    }
  }
});

test('past the cell limit the middle is replaced whole, still a true diff', () => {
  const before = text('same', ...Array.from({ length: 50 }, (_, i) => `old ${i}`), 'keep', 'tail');
  const after = text('same', ...Array.from({ length: 50 }, (_, i) => `new ${i}`), 'keep', 'tail');
  const diff = unifiedLineDiff(before, after, { cellLimit: 100 });
  assert.equal(applyDiff(before, diff), after);
  assert.equal(diff.split('\n').filter((row) => row.startsWith('-old')).length, 50);
  assert.equal(diff.split('\n').filter((row) => row.startsWith('@@')).length, 1);
});

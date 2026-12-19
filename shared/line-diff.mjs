'use strict';

// A unified line diff of two texts, by longest common subsequence. Small on
// purpose (the pipeline revisions use it, server/services/pipeline-service.mjs):
// the lines both texts start and end with are set aside, the rest goes
// through one LCS table. Past LCS_CELL_LIMIT cells the middle is shown as
// removed and added whole: still a true diff, only not the shortest.
//
// No dependency and no Node API, so the browser can load this file too.

export const LCS_CELL_LIMIT = 4_000_000;
const NO_NEWLINE = '\\ No newline at end of file';

/** A text's lines, each with its line end; the last may have none. */
function linesOf(text) {
  return String(text ?? '').match(/[^\n]*\n|[^\n]+$/g) || [];
}

/**
 * The steps from `a` to `b` (arrays of lines): [{ op: ' ' | '-' | '+', line }],
 * removed lines before added ones within a change.
 */
export function diffLines(a, b, { cellLimit = LCS_CELL_LIMIT } = {}) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const ops = [];
  for (let i = 0; i < start; i += 1) ops.push({ op: ' ', line: a[i] });
  const n = endA - start;
  const m = endB - start;
  if (n && m && n * m <= cellLimit) {
    // table[i][j]: the LCS length of a[start+i..] and b[start+j..].
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * width + j] = a[start + i] === b[start + j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        ops.push({ op: ' ', line: a[start + i] });
        i += 1;
        j += 1;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        ops.push({ op: '-', line: a[start + i] });
        i += 1;
      } else {
        ops.push({ op: '+', line: b[start + j] });
        j += 1;
      }
    }
    for (; i < n; i += 1) ops.push({ op: '-', line: a[start + i] });
    for (; j < m; j += 1) ops.push({ op: '+', line: b[start + j] });
  } else {
    for (let i = start; i < endA; i += 1) ops.push({ op: '-', line: a[i] });
    for (let j = start; j < endB; j += 1) ops.push({ op: '+', line: b[j] });
  }
  for (let i = endA; i < a.length; i += 1) ops.push({ op: ' ', line: a[i] });
  return ops;
}

/**
 * The unified diff from `oldText` to `newText` with `context` lines around
 * each change; '' when the texts are equal. The header lines are
 * `--- oldLabel` and `+++ newLabel`.
 */
export function unifiedLineDiff(oldText, newText, { context = 3, oldLabel = 'a', newLabel = 'b', cellLimit = LCS_CELL_LIMIT } = {}) {
  if (String(oldText ?? '') === String(newText ?? '')) return '';
  const ops = diffLines(linesOf(oldText), linesOf(newText), { cellLimit });
  // Each step's line numbers in the old and the new text (1-based, the next line there).
  let oldAt = 1;
  let newAt = 1;
  const steps = ops.map((step) => {
    const at = { ...step, oldAt, newAt };
    if (step.op !== '+') oldAt += 1;
    if (step.op !== '-') newAt += 1;
    return at;
  });
  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  let index = 0;
  while (index < steps.length) {
    while (index < steps.length && steps[index].op === ' ') index += 1;
    if (index >= steps.length) break;
    const from = Math.max(0, index - context);
    // The hunk runs on while the next change starts within 2 * context lines.
    let to = index;
    let quiet = 0;
    for (let k = index; k < steps.length; k += 1) {
      if (steps[k].op === ' ') {
        quiet += 1;
        if (quiet > context * 2) break;
      } else {
        quiet = 0;
        to = k;
      }
    }
    const end = Math.min(steps.length, to + 1 + context);
    const hunk = steps.slice(from, end);
    const oldCount = hunk.filter((step) => step.op !== '+').length;
    const newCount = hunk.filter((step) => step.op !== '-').length;
    const oldStart = oldCount ? hunk[0].oldAt : hunk[0].oldAt - 1;
    const newStart = newCount ? hunk[0].newAt : hunk[0].newAt - 1;
    out.push(`@@ -${oldStart}${oldCount === 1 ? '' : `,${oldCount}`} +${newStart}${newCount === 1 ? '' : `,${newCount}`} @@`);
    for (const step of hunk) {
      const ended = step.line.endsWith('\n');
      out.push(step.op + (ended ? step.line.slice(0, -1) : step.line));
      if (!ended) out.push(NO_NEWLINE);
    }
    index = end;
  }
  return `${out.join('\n')}\n`;
}

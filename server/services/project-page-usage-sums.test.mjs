import test from 'node:test';
import assert from 'node:assert/strict';
import { usageSumsOf } from './project-page.mjs';

const SUMS = { turns: 2, inputTokens: 40, outputTokens: 5, cacheTokens: 0, costUsd: 0.25, noCostTurns: 0 };

test('usageSumsOf: each slice\'s, milestone\'s and release group\'s sums by id, without their keys', () => {
  const block = {
    measure: 'tokens+cost',
    since: '2026-11-30',
    totals: { ...SUMS, turns: 9 },
    weeks: [{ week: '2026-11-30', ...SUMS }],
    slices: [{ sliceId: 'slc_a', key: 'a1', milestoneId: 'mil_1', ...SUMS }],
    milestones: [{ milestoneId: 'mil_1', key: 'm1', ...SUMS }],
    releaseGroups: [{ releaseGroupId: 'rg_1', key: 'v1', ...SUMS }],
  };
  assert.deepEqual(usageSumsOf(block), {
    measure: 'tokens+cost',
    slices: { slc_a: SUMS },
    milestones: { mil_1: SUMS },
    releaseGroups: { rg_1: SUMS },
  });
});

test('usageSumsOf: no block is null; a block without lines or release groups has empty maps; rows without an id are left out', () => {
  assert.equal(usageSumsOf(null), null);
  assert.equal(usageSumsOf('x'), null);
  assert.deepEqual(usageSumsOf({ measure: 'turns', slices: [{ key: 'lost', turns: 1 }, { sliceId: '', turns: 1 }] }), { measure: 'turns', slices: {}, milestones: {}, releaseGroups: {} });
});

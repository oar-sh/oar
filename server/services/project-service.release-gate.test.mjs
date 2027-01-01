import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { migrateReleaseGroups } from '../migrations/0084-project-release-groups.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { mergedMarkCurrent, mergedMarkEvidence, releaseMergedStale, releaseMergedState } from './project-release-groups.mjs';

// The release close gate and the merged mark that stays on a slice: the mark
// counts only on an implemented or verified slice whose implemented commit
// is the one the mark was set for.

const SELF = 'relay-a-instance';
const FIRST = 'a'.repeat(39) + '1'; // the first implemented commit
const SECOND = 'b'.repeat(39) + '2'; // the rework's commit
const MERGE = 'c'.repeat(39) + '3'; // a merge commit on the target that holds FIRST
const MERGE_2 = 'd'.repeat(39) + '4'; // a later one that holds SECOND
const RELEASE_COMMIT = 'e'.repeat(39) + '5';
const E = PROJECT_ERRORS;

const owner = { kind: 'person' };
const agent = (conversationId, rights = []) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights, lineage: [] });
const worker = agent('conv-work');
const checker = agent('conv-check');
const planner = agent('conv-plan', ['slices']);
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;
const okCheck = (commit) => ({ commitCheck: { result: 'ok', commit, checkedAt: '2026-12-01T09:59:00Z', relayId: SELF, ref: 'refs/remotes/origin/main' } });

/** alpha: m1 (s1, s2), both in the release group r; s2 is dropped, s1 is implemented with FIRST by the worker. */
function seeded() {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  migrateReleaseGroups(db);
  let n = 0;
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => Date.parse('2026-12-01T10:00:00Z'),
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
  });
  service.createProject(owner, { key: 'alpha', name: 'Alpha', repo: { url: 'https://example.com/demo/alpha.git', branch: 'main' } });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  service.addReleaseGroup(owner, 'alpha', { key: 'r' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { milestones: ['m1'] } });
  service.setSliceState(owner, 'alpha', 's2', { state: 'dropped', note: 'later' });
  service.setSliceState(owner, 'alpha', 's1', { state: 'ready' });
  implement(service, FIRST);
  return { db, service };
}

function implement(service, commit) {
  service.setSliceState(worker, 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit });
}
const sendBack = (service) => service.setSliceState(owner, 'alpha', 's1', { state: 'in_progress', note: 'needs rework' });
const group = (service) => service.readProject('alpha').releaseGroups.find((item) => item.key === 'r');
const slice = (service) => service.readProject('alpha').milestones[0].slices.find((item) => item.key === 's1');
const close = (service) => service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT });
const openKeys = (service) => group(service).open.map((item) => [item.key, item.state, item.merged, item.stale === true]);

function refusedClose(service) {
  let refusal;
  assert.throws(() => close(service), (error) => { refusal = error; return code(E.releaseNotDone)(error); });
  return refusal;
}

test('a normally merged slice closes the release: the mark names a merge commit, not the implemented one', () => {
  for (const [label, mark] of [
    ['an agent\'s mark with its check', (service) => service.markMerged(planner, 'alpha', 's1', { commit: MERGE }, okCheck(MERGE))],
    ['the owner\'s mark', (service) => service.markMerged(owner, 'alpha', 's1', { commit: MERGE })],
  ]) {
    const { service } = seeded();
    assert.deepEqual(openKeys(service), [['s1', 'implemented', null, false]], label);
    const marked = mark(service);
    assert.deepEqual(marked.merged.implemented, { commit: FIRST, branch: null, at: '2026-12-01T10:00:00.000Z' }, label);
    assert.deepEqual(group(service).open, [], label);
    assert.deepEqual(group(service).merged, { merged: 1, pending: 0, dropped: 1, total: 2 }, label);
    const closed = close(service);
    assert.equal(closed.state, 'released', label);
    assert.deepEqual(closed.release.shipped.map((item) => [item.key, item.commit]), [['s1', MERGE]], label);
    assert.deepEqual(closed.release.dropped.map((item) => item.key), ['s2'], label);
    assert.equal(closed.release.notes, '## r\n\n### First\n- One (s1)', label);
  }
});

test('a verified slice whose check marked it by itself closes the release', () => {
  const { service } = seeded();
  service.setSliceState(checker, 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: FIRST }, okCheck(FIRST));
  assert.equal(slice(service).merged.implemented.commit, FIRST);
  assert.deepEqual(group(service).open, []);
  assert.deepEqual(close(service).release.shipped.map((item) => item.commit), [FIRST]);
});

test('a slice sent back to in_progress keeps the release open, though its merged mark stays', () => {
  const { service } = seeded();
  service.markMerged(planner, 'alpha', 's1', { commit: MERGE }, okCheck(MERGE));
  sendBack(service);
  assert.equal(slice(service).merged.commit, MERGE, 'the mark stays on the slice');
  assert.deepEqual(openKeys(service), [['s1', 'in_progress', null, true]]);
  assert.deepEqual(group(service).merged, { merged: 0, pending: 0, dropped: 1, total: 2 });
  assert.equal(group(service).notesDraft, '## r\n\nNothing merged yet.\n');
  const refusal = refusedClose(service);
  assert.equal(refusal.message, 'not merged or dropped: s1 (in_progress, not merged: its merged mark is of earlier work)');
  assert.deepEqual(refusal.details.open.map((item) => [item.key, item.stale]), [['s1', true]]);
  assert.equal(group(service).state, 'open');
  // Implemented again with the commit the mark was set for: the mark counts again.
  service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: FIRST });
  assert.deepEqual(group(service).open, []);
  assert.deepEqual(close(service).release.shipped.map((item) => item.commit), [MERGE]);
});

test('a slice re-implemented with a new, unmerged commit keeps the release open until it is marked again', () => {
  const { service } = seeded();
  service.markMerged(planner, 'alpha', 's1', { commit: MERGE }, okCheck(MERGE));
  sendBack(service);
  service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: SECOND });
  assert.equal(slice(service).state, 'implemented');
  assert.equal(slice(service).merged.commit, MERGE, 'the mark stays on the slice');
  assert.deepEqual(openKeys(service), [['s1', 'implemented', null, true]]);
  assert.equal(refusedClose(service).message, 'not merged or dropped: s1 (implemented, not merged: its merged mark is of earlier work)');
  // The same mark given again is taken as a new one, for the rework.
  const again = service.markMerged(planner, 'alpha', 's1', { commit: MERGE }, okCheck(MERGE));
  assert.notEqual(again.unchanged, true);
  assert.equal(again.merged.implemented.commit, SECOND);
  assert.equal(service.markMerged(planner, 'alpha', 's1', { commit: MERGE }, okCheck(MERGE)).unchanged, true);
  assert.deepEqual(group(service).open, []);
  service.markMerged(planner, 'alpha', 's1', { commit: MERGE_2 }, okCheck(MERGE_2));
  assert.deepEqual(close(service).release.shipped.map((item) => item.commit), [MERGE_2]);
});

test('an implemented commit changed in place after the mark keeps the release open too', () => {
  const { service } = seeded();
  service.markMerged(owner, 'alpha', 's1', { commit: MERGE });
  service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: SECOND });
  assert.deepEqual(openKeys(service), [['s1', 'implemented', null, true]]);
  refusedClose(service);
});

test('a verified slice sent back and implemented again is open until its new commit is verified on the target', () => {
  const { service } = seeded();
  service.setSliceState(checker, 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: FIRST }, okCheck(FIRST));
  service.setSliceState(owner, 'alpha', 's1', { state: 'implemented', note: 'found a fault' });
  assert.deepEqual(group(service).open, [], 'reopened to implemented with its commit: still merged');
  sendBack(service);
  service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: SECOND });
  assert.deepEqual(openKeys(service), [['s1', 'implemented', null, true]]);
  refusedClose(service);
  service.setSliceState(checker, 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests again', commit: SECOND }, okCheck(SECOND));
  assert.equal(slice(service).merged.commit, SECOND);
  assert.deepEqual(close(service).release.shipped.map((item) => item.commit), [SECOND]);
});

test('a verified check that answers ok for the marked commit after rework leaves the stale mark alone; only markMerged sets it anew', () => {
  const { service } = seeded();
  service.setSliceState(checker, 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: MERGE }, okCheck(MERGE));
  assert.deepEqual([slice(service).merged.commit, slice(service).merged.implemented.commit], [MERGE, FIRST]);
  service.setSliceState(owner, 'alpha', 's1', { state: 'implemented', note: 'found a fault' });
  sendBack(service);
  service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: SECOND });
  assert.deepEqual(openKeys(service), [['s1', 'implemented', null, true]]);
  service.setSliceState(checker, 'alpha', 's1', { state: 'verified', checkNote: 'the target holds the rework', commit: MERGE }, okCheck(MERGE));
  assert.deepEqual([slice(service).merged.commit, slice(service).merged.implemented.commit], [MERGE, FIRST], 'the old mark, left alone');
  assert.deepEqual(openKeys(service), [['s1', 'verified', null, true]]);
  refusedClose(service);
  service.markMerged(planner, 'alpha', 's1', { commit: MERGE }, okCheck(MERGE));
  assert.deepEqual([slice(service).merged.commit, slice(service).merged.implemented.commit], [MERGE, SECOND], 'the explicit mark sets it anew');
  assert.deepEqual(group(service).open, []);
});

test('a mark is of the implemented evidence it keeps; evidence without a commit goes by branch and time', () => {
  const at = '2026-12-01T09:00:00Z';
  const row = (implemented, mark, state = 'implemented') => ({ state, implemented, merged: { commit: MERGE, at, ...mark } });
  assert.equal(mergedMarkEvidence({ implemented_json: JSON.stringify({ commit: FIRST, at, relayId: SELF }) }).commit, FIRST);
  assert.equal(mergedMarkEvidence({ implemented: null }), null);
  const first = { commit: FIRST, branch: 'work', at };
  assert.equal(releaseMergedState(row(first, { implemented: first })), 'merged');
  assert.equal(releaseMergedState(row({ ...first, at: '2026-12-02T09:00:00Z' }, { implemented: first })), 'merged', 'the same commit booked again');
  assert.equal(releaseMergedState(row({ ...first, commit: SECOND }, { implemented: first })), null);
  assert.equal(releaseMergedStale(row({ ...first, commit: SECOND }, { implemented: first })), true);
  assert.equal(releaseMergedState(row(first, { implemented: first, check: { result: 'pending' } })), 'pending');
  assert.equal(releaseMergedState(row({ ...first, commit: SECOND }, { implemented: first, check: { result: 'pending' } })), null);
  for (const state of ['planned', 'ready', 'in_progress', 'dropped']) {
    assert.equal(releaseMergedState(row(first, { implemented: first }, state)), null, state);
  }
  assert.equal(releaseMergedStale(row(first, { implemented: first }, 'in_progress')), true);
  assert.equal(releaseMergedStale({ state: 'in_progress', merged: null }), false, 'no mark is not a stale one');
  assert.equal(releaseMergedStale(row(first, { implemented: first, check: { result: 'not_on_target' } }, 'in_progress')), false);
  const branchOnly = { commit: null, branch: 'work', at };
  assert.equal(mergedMarkCurrent({ commit: MERGE, implemented: branchOnly }, { implemented: branchOnly }), true);
  assert.equal(mergedMarkCurrent({ commit: MERGE, implemented: branchOnly }, { implemented: { ...branchOnly, at: '2026-12-02T09:00:00Z' } }), false);
  assert.equal(mergedMarkCurrent({ commit: MERGE, implemented: branchOnly }, { implemented: { ...branchOnly, branch: 'other' } }), false);
  assert.equal(mergedMarkCurrent({ commit: MERGE, implemented: null }, { implemented: null }), true, 'the owner verified a slice nobody booked implemented');
  assert.equal(mergedMarkCurrent({ commit: MERGE, implemented: null }, { implemented: first }), false);
  assert.equal(mergedMarkCurrent(null, { implemented: first }), false);
});

test('a mark from before it kept the evidence goes by the order of events', () => {
  const mark = { commit: MERGE, branch: 'main', at: '2026-12-01T09:00:00Z', by: { kind: 'relay' }, check: { result: 'ok' } };
  const row = (implemented) => ({ state: 'implemented', implemented, merged: mark });
  assert.equal(releaseMergedState(row({ commit: FIRST, at: '2026-12-01T08:00:00Z' })), 'merged', 'implemented before the mark');
  assert.equal(releaseMergedState(row({ commit: SECOND, at: '2026-12-01T09:30:00Z' })), null, 'implemented again after the mark');
  assert.equal(releaseMergedState(row({ commit: FIRST, at: '2026-12-01T08:00:00Z', correctedAt: '2026-12-01T09:30:00Z' })), null, 'its commit corrected after the mark');
  assert.equal(releaseMergedState(row({ commit: MERGE, at: '2026-12-01T09:30:00Z' })), 'merged', 'implemented again with the marked commit itself');
  assert.equal(releaseMergedState(row(null)), 'merged');
  assert.equal(releaseMergedState({ ...row({ commit: FIRST, at: '2026-12-01T08:00:00Z' }), state: 'in_progress' }), null);
});

test('the service reads an old mark the same way: rework after it holds the close', () => {
  const { db, service } = seeded();
  const old = { commit: MERGE, branch: 'main', at: '2026-12-01T09:00:00Z', by: { kind: 'relay' }, check: { result: 'ok', checkedAt: '2026-12-01T09:00:00Z', relayId: SELF } };
  const set = (implementedAt, commit) => db.prepare(`UPDATE project_slices SET merged_json = ?, implemented_json = ? WHERE key = 's1'`)
    .run(JSON.stringify(old), JSON.stringify({ relayId: SELF, conversationId: 'conv-work', kind: 'agent', commit, branch: null, at: implementedAt }));
  set('2026-12-01T09:30:00Z', SECOND);
  assert.deepEqual(openKeys(service), [['s1', 'implemented', null, true]]);
  refusedClose(service);
  set('2026-12-01T08:00:00Z', FIRST);
  assert.deepEqual(group(service).open, []);
  assert.equal(close(service).state, 'released');
});

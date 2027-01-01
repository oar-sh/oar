import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { migrateReleaseGroups } from '../migrations/0084-project-release-groups.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { RELEASE_ACTIONS, releaseMergedState, releaseNotesDraft } from './project-release-groups.mjs';

const SELF = 'relay-a-instance';
const OTHER_RELAY = 'relay-b-instance';
const COMMIT = 'c'.repeat(39) + '1';
const RELEASE_COMMIT = 'd'.repeat(39) + '2';
const E = PROJECT_ERRORS;

const owner = { kind: 'person' };
const agent = (conversationId, rights = []) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights, lineage: [] });
const peer = (conversationId, rights = []) => ({ kind: 'peer', relayId: OTHER_RELAY, conversationId, relayName: 'relay B', rights, lineage: [] });
const planner = agent('conv-plan', ['slices']);
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

function setup({ tables = true } = {}) {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  if (tables) migrateReleaseGroups(db);
  let n = 0;
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => Date.parse('2026-12-01T10:00:00Z'),
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
  });
  return { db, service };
}

/** alpha: m1 (s1, s2), m2 (s3); a repo, so slices may be marked merged. */
function seeded(options) {
  const ctx = setup(options);
  const { service } = ctx;
  service.createProject(owner, { key: 'alpha', name: 'Alpha', repo: { url: 'https://example.com/demo/alpha.git', branch: 'main' } });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Second' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 's3', title: 'Three' });
  return ctx;
}

const read = (service) => service.readProject('alpha');
const group = (service, key) => read(service).releaseGroups.find((item) => item.key === key);
const sliceOf = (service, key) => read(service).milestones.flatMap((m) => m.slices).find((s) => s.key === key);

// A mark counts on an implemented or verified slice only: a slice in another state is set implemented.
function setMerged(db, key, merged) {
  db.prepare(`UPDATE project_slices SET merged_json = ?, state = CASE WHEN state IN ('implemented', 'verified') THEN state ELSE 'implemented' END WHERE key = ?`)
    .run(merged == null ? null : JSON.stringify(merged), key);
}
const okMerged = { commit: COMMIT, branch: 'main', at: '2026-12-01T09:00:00Z', by: { kind: 'relay' }, check: { result: 'ok', checkedAt: '2026-12-01T09:00:00Z', relayId: SELF } };
const pendingMerged = { ...okMerged, check: { result: 'pending', reason: 'not_fetched', checkedAt: '2026-12-01T09:00:00Z', relayId: SELF } };

// -- pure helpers -------------------------------------------------------------

test('merged state: an ok check or the owner\'s mark without one is merged; a pending check is not', () => {
  assert.equal(releaseMergedState({ merged_json: null }), null);
  assert.equal(releaseMergedState({ state: 'verified', merged: okMerged }), 'merged');
  assert.equal(releaseMergedState({ state: 'implemented', merged: { commit: COMMIT, by: { kind: 'person' } } }), 'merged');
  assert.equal(releaseMergedState({ state: 'implemented', merged_json: JSON.stringify(pendingMerged) }), 'pending');
  assert.equal(releaseMergedState({ state: 'verified', merged: { ...okMerged, check: { result: 'not_on_target' } } }), null);
});

test('the notes draft lists merged slices per milestone in order, by title and key', () => {
  const milestones = [{ id: 'm1', title: 'First' }, { id: 'm2', title: 'Second' }];
  const slices = [
    { id: 'a', key: 'S1', title: 'One', state: 'verified', milestone_id: 'm1', merged: okMerged },
    { id: 'b', key: 'S2', title: 'Two', state: 'dropped', milestone_id: 'm1', merged: okMerged },
    { id: 'c', key: 'S3', title: 'Three', state: 'implemented', milestone_id: 'm2', merged: pendingMerged },
    { id: 'd', key: 'S4', title: 'Four', state: 'implemented', milestone_id: 'm2', merged: { commit: COMMIT } },
  ];
  assert.equal(releaseNotesDraft({ heading: '1.2.0', milestones, slices }), '## 1.2.0\n\n### First\n- One (S1)\n\n### Second\n- Four (S4)\n');
  assert.equal(releaseNotesDraft({ heading: 'v1', milestones, slices: [] }), '## v1\n\nNothing merged yet.\n');
});

// -- groups -------------------------------------------------------------------

test('a group is added, placed, renamed and deleted; keys are unique per project', () => {
  const { service } = seeded();
  const first = service.addReleaseGroup(owner, 'alpha', { key: '1.0.0', title: 'First release' });
  assert.equal(first.state, 'open');
  assert.equal(first.version, 1);
  assert.match(first.releaseGroupId, /^rel_/);
  service.addReleaseGroup(owner, 'alpha', { key: '0.9.0', after: undefined });
  service.addReleaseGroup(owner, 'alpha', { key: '1.1.0', after: '1.0.0' });
  assert.deepEqual(read(service).releaseGroups.map((g) => g.key), ['1.0.0', '1.1.0', '0.9.0']);
  assert.equal(group(service, '0.9.0').title, '0.9.0', 'the title defaults to the key');
  assert.throws(() => service.addReleaseGroup(owner, 'alpha', { key: '1.0.0' }), code(E.keyTaken));
  assert.throws(() => service.addReleaseGroup(owner, 'alpha', { key: 'rel_x' }), code(E.invalid));
  const moved = service.updateReleaseGroup(owner, 'alpha', '0.9.0', { after: '' });
  assert.deepEqual(moved.order.length, 3);
  assert.deepEqual(read(service).releaseGroups.map((g) => g.key), ['0.9.0', '1.0.0', '1.1.0']);
  const renamed = service.updateReleaseGroup(owner, 'alpha', '1.1.0', { title: 'Later', goal: 'polish' }, { version: 1 });
  assert.equal(renamed.version, 2);
  assert.throws(() => service.updateReleaseGroup(owner, 'alpha', '1.1.0', { title: 'Again' }, { version: 1 }), code(E.conflict));
  assert.equal(service.updateReleaseGroup(owner, 'alpha', '1.1.0', { title: 'Later' }).unchanged, true);
  assert.equal(service.deleteReleaseGroup(owner, 'alpha', '0.9.0').deleted, true);
  assert.deepEqual(read(service).releaseGroups.map((g) => [g.key, g.position]), [['1.0.0', 1], ['1.1.0', 2]]);
  assert.throws(() => service.updateReleaseGroup(owner, 'alpha', '0.9.0', { title: 'x' }), code(E.releaseNotFound));
  const actions = service.readHistory('alpha', { limit: 50 }).entries.map((entry) => entry.action);
  for (const action of [RELEASE_ACTIONS.add, RELEASE_ACTIONS.update, RELEASE_ACTIONS.remove]) assert.ok(actions.includes(action), action);
});

test('one group per item: adding a slice or milestone to another group moves it out of the first', () => {
  const { service } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'a' });
  service.addReleaseGroup(owner, 'alpha', { key: 'b' });
  service.setReleaseMembers(owner, 'alpha', 'a', { add: { milestones: ['m1'], slices: ['s3'] } });
  assert.deepEqual(group(service, 'a').effective.length, 3);
  const moved = service.setReleaseMembers(owner, 'alpha', 'b', { add: { slices: ['s1', 's3'] } });
  assert.deepEqual(moved.moved.map((item) => [item.kind, item.key, item.fromKey]), [['slice', 's1', 'a'], ['slice', 's3', 'a']]);
  assert.deepEqual(group(service, 'a').effective, [sliceOf(service, 's2').id]);
  assert.deepEqual(group(service, 'b').effective.sort(), [sliceOf(service, 's1').id, sliceOf(service, 's3').id].sort());
  assert.equal(sliceOf(service, 's1').releaseGroupId, group(service, 'b').id);
  assert.equal(group(service, 'a').version, 3, 'the group that lost items moved on too');
  // The milestone moves; s1 keeps its own row in b.
  const second = service.setReleaseMembers(owner, 'alpha', 'b', { add: { milestones: ['m1'] } });
  assert.deepEqual(second.moved.map((item) => [item.kind, item.key]), [['milestone', 'm1']]);
  assert.deepEqual(group(service, 'a').effective, []);
  assert.equal(group(service, 'b').effective.length, 3);
  const back = service.setReleaseMembers(owner, 'alpha', 'a', { add: { milestones: ['m1'] } });
  assert.deepEqual(back.stayElsewhere.map((item) => [item.key, item.releaseKey]), [['s1', 'b']]);
  assert.equal(sliceOf(service, 's1').releaseGroupId, group(service, 'b').id);
  assert.equal(sliceOf(service, 's2').releaseGroupId, group(service, 'a').id);
});

test('removing a slice that belongs by its milestone keeps it out; removing the milestone clears that', () => {
  const { service } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'a' });
  service.setReleaseMembers(owner, 'alpha', 'a', { add: { milestones: ['m1'] } });
  const out = service.setReleaseMembers(owner, 'alpha', 'a', { remove: { slices: ['s2'] } });
  assert.deepEqual(out.keptOut, [sliceOf(service, 's2').id]);
  assert.deepEqual(group(service, 'a').keptOut, [sliceOf(service, 's2').id]);
  assert.equal(sliceOf(service, 's2').releaseGroupId, null);
  assert.equal(service.setReleaseMembers(owner, 'alpha', 'a', { remove: { slices: ['s2'] } }).unchanged, true);
  service.setReleaseMembers(owner, 'alpha', 'a', { add: { slices: ['s2'] } });
  assert.equal(sliceOf(service, 's2').releaseGroupId, group(service, 'a').id);
  service.setReleaseMembers(owner, 'alpha', 'a', { remove: { milestones: ['m1'] } });
  assert.deepEqual(group(service, 'a').effective, [sliceOf(service, 's2').id], 's2 stays by its own row');
  assert.throws(() => service.setReleaseMembers(owner, 'alpha', 'a', {}), code(E.invalid));
  assert.throws(() => service.setReleaseMembers(owner, 'alpha', 'a', { add: { slices: ['s1'] }, remove: { slices: ['s1'] } }), code(E.invalid));
  assert.throws(() => service.setReleaseMembers(owner, 'alpha', 'a', { add: { slices: ['nope'] } }), code(E.sliceNotFound));
});

test('groups take milestones as they are: a closed or parked milestone keeps its state', () => {
  const { service } = seeded();
  service.setSliceState(owner, 'alpha', 's3', { state: 'dropped', note: 'not needed' });
  service.closeMilestone(owner, 'alpha', 'm2');
  service.parkMilestone(owner, 'alpha', 'm1');
  service.addReleaseGroup(owner, 'alpha', { key: 'a' });
  service.setReleaseMembers(owner, 'alpha', 'a', { add: { milestones: ['m1', 'm2'] } });
  const view = read(service);
  assert.deepEqual(view.milestones.map((m) => [m.key, m.state]), [['m1', 'parked'], ['m2', 'closed']]);
  assert.equal(group(service, 'a').effective.length, 3);
});

// -- close, notes, reopen -------------------------------------------------------

test('a release closes only when every slice is merged or dropped; the refusal lists the open ones', () => {
  const { service, db } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: '1.0.0' });
  service.setReleaseMembers(owner, 'alpha', '1.0.0', { add: { milestones: ['m1'], slices: ['s3'] } });
  setMerged(db, 's1', okMerged);
  setMerged(db, 's2', pendingMerged);
  let refusal;
  assert.throws(() => service.closeRelease(planner, 'alpha', '1.0.0', { commit: RELEASE_COMMIT }), (error) => { refusal = error; return code(E.releaseNotDone)(error); });
  assert.equal(refusal.status, 409);
  assert.equal(refusal.message, 'not merged or dropped: s2 (implemented, merge pending), s3 (planned, not merged)');
  assert.deepEqual(refusal.details.open.map((item) => [item.key, item.state, item.merged]), [['s2', 'implemented', 'pending'], ['s3', 'planned', null]]);
  assert.deepEqual(group(service, '1.0.0').open.map((item) => item.key), ['s2', 's3']);
  setMerged(db, 's2', okMerged);
  service.setSliceState(owner, 'alpha', 's3', { state: 'dropped', note: 'later' });
  const closed = service.closeRelease(planner, 'alpha', '1.0.0', { commit: RELEASE_COMMIT.toUpperCase(), tag: 'v1.0.0' });
  assert.equal(closed.state, 'released');
  const { release } = closed;
  assert.equal(release.releaseVersion, '1.0.0', 'the version defaults to the key');
  assert.equal(release.commit, RELEASE_COMMIT);
  assert.equal(release.tag, 'v1.0.0');
  assert.deepEqual(release.shipped.map((item) => [item.key, item.milestoneKey, item.commit]), [['s1', 'm1', COMMIT], ['s2', 'm1', COMMIT]]);
  assert.deepEqual(release.dropped.map((item) => item.key), ['s3']);
  assert.equal(release.by.kind, 'agent');
  assert.equal(release.by.conversationId, 'conv-plan');
  assert.equal(release.notes, '## 1.0.0\n\n### First\n- One (s1)\n- Two (s2)');
  // Nothing else changed state.
  assert.deepEqual(read(service).milestones.map((m) => m.state), ['open', 'open']);
  assert.deepEqual(['s1', 's2'].map((key) => sliceOf(service, key).state), ['implemented', 'implemented']);
  const view = group(service, '1.0.0');
  assert.equal(view.state, 'released');
  assert.equal(view.notesDraft, null);
  assert.deepEqual(view.release, release);
  assert.throws(() => service.closeRelease(owner, 'alpha', '1.0.0', { commit: RELEASE_COMMIT }), code(E.releaseClosed));
});

test('close checks its input: a full commit, a ref-shaped tag, notes within bounds, a known version', () => {
  const { service, db } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'r' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { slices: ['s1'] } });
  setMerged(db, 's1', okMerged);
  assert.throws(() => service.closeRelease(owner, 'alpha', 'r', {}), code(E.invalid));
  assert.throws(() => service.closeRelease(owner, 'alpha', 'r', { commit: 'abc123' }), code(E.invalid));
  assert.throws(() => service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT, tag: 'bad tag' }), code(E.invalid));
  assert.throws(() => service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT, notes: 'x'.repeat(20_001) }), code(E.tooLong));
  assert.throws(() => service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT, releaseVersion: 'x'.repeat(41) }), code(E.tooLong));
  assert.throws(() => service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT, shipped: [] }), code(E.invalid));
  assert.throws(() => service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT }, { version: 9 }), code(E.conflict));
  const closed = service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT, releaseVersion: '2.0.0', notes: 'My notes\r\n' });
  assert.equal(closed.release.releaseVersion, '2.0.0');
  assert.equal(closed.release.notes, 'My notes');
  assert.equal(closed.release.tag, null);
  assert.equal(closed.release.by.kind, 'person');
});

test('notes are edited after the release; an open group has none to edit', () => {
  const { service, db } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'r' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { slices: ['s1'] } });
  assert.throws(() => service.setReleaseNotes(planner, 'alpha', 'r', { notes: 'x' }), code(E.invalid));
  assert.match(group(service, 'r').notesDraft, /^## r\n/);
  setMerged(db, 's1', okMerged);
  const { version } = service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT });
  const edited = service.setReleaseNotes(planner, 'alpha', 'r', { notes: '## r\n\nShipped.' }, { version });
  assert.equal(edited.version, version + 1);
  assert.equal(group(service, 'r').release.notes, '## r\n\nShipped.');
  assert.equal(service.setReleaseNotes(planner, 'alpha', 'r', { notes: '## r\n\nShipped.' }).unchanged, true);
  assert.throws(() => service.setReleaseNotes(planner, 'alpha', 'r', {}), code(E.invalid));
});

test('a released group takes no new items, its items may leave, and its key stays', () => {
  const { service, db } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'r' });
  service.addReleaseGroup(owner, 'alpha', { key: 'next' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { slices: ['s1', 's2'] } });
  setMerged(db, 's1', okMerged);
  setMerged(db, 's2', okMerged);
  service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT });
  assert.throws(() => service.setReleaseMembers(owner, 'alpha', 'r', { add: { slices: ['s3'] } }), code(E.releaseClosed));
  service.setReleaseMembers(owner, 'alpha', 'next', { add: { slices: ['s2'] } });
  assert.deepEqual(group(service, 'r').release.shipped.map((item) => item.key), ['s1', 's2'], 'the record of what shipped stays');
  assert.throws(() => service.updateReleaseGroup(owner, 'alpha', 'r', { key: 'r2' }), code(E.releaseClosed));
  assert.equal(service.updateReleaseGroup(owner, 'alpha', 'r', { title: 'Renamed' }).version > 1, true);
  assert.throws(() => service.deleteReleaseGroup(owner, 'alpha', 'r'), code(E.releaseClosed));
});

test('reopen is the owner\'s alone, even for an agent with every right; a reopened group closes again', () => {
  const { service, db } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'r' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { slices: ['s1'] } });
  setMerged(db, 's1', okMerged);
  service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT });
  const all = agent('conv-all', ['slices', 'milestones', 'projects']);
  assert.throws(() => service.reopenRelease(all, 'alpha', 'r'), code(E.ownerOnly));
  assert.throws(() => service.reopenRelease(peer('conv-peer', ['slices', 'milestones', 'projects']), 'alpha', 'r'), code(E.ownerOnly));
  const reopened = service.reopenRelease(owner, 'alpha', 'r');
  assert.equal(reopened.state, 'open');
  assert.equal(group(service, 'r').release, null);
  assert.equal(service.reopenRelease(owner, 'alpha', 'r').unchanged, true);
  const history = service.readHistory('alpha', { limit: 50 }).entries.find((entry) => entry.action === RELEASE_ACTIONS.reopen);
  assert.equal(history.before.release.commit, RELEASE_COMMIT, 'the release it had is in its history');
  assert.equal(service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT }).state, 'released');
});

test('an empty group only the owner closes; a draft project closes none', () => {
  const { service } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'empty' });
  assert.throws(() => service.closeRelease(planner, 'alpha', 'empty', { commit: RELEASE_COMMIT }), code(E.ownerOnly));
  assert.equal(service.closeRelease(owner, 'alpha', 'empty', { commit: RELEASE_COMMIT }).state, 'released');
  service.createProject(owner, { key: 'beta', name: 'Beta', state: 'draft' });
  service.addReleaseGroup(owner, 'beta', { key: 'r' });
  assert.throws(() => service.closeRelease(owner, 'beta', 'r', { commit: RELEASE_COMMIT }), code(E.draft));
});

test('next_slice follows the groups\' order when a group is put after another or at the top; the plan right moves one, others are refused', () => {
  const { service } = seeded();
  for (const key of ['s1', 's2', 's3']) service.setSliceState(owner, 'alpha', key, { state: 'ready' });
  for (const key of ['one', 'two', 'three']) service.addReleaseGroup(owner, 'alpha', { key });
  const keys = () => read(service).releaseGroups.map((g) => g.key);
  const last = keys().at(-1);
  const first = keys()[0];
  const middle = keys()[1];
  const member = { [first]: 's1', [middle]: 's2', [last]: 's3' };
  for (const [key, slice] of Object.entries(member)) service.setReleaseMembers(owner, 'alpha', key, { add: { slices: [slice] } });
  assert.equal(service.nextSlice('alpha').slice.key, 's1');
  // The last group to the top (after ""), as a drop above the first one sends it.
  const { version } = group(service, last);
  service.updateReleaseGroup(planner, 'alpha', group(service, last).id, { after: '' }, { version });
  assert.deepEqual(keys(), [last, first, middle]);
  let next = service.nextSlice('alpha');
  assert.equal(next.slice.key, 's3');
  assert.equal(next.releaseGroup.key, last);
  // And after another one, by that group's id.
  service.updateReleaseGroup(planner, 'alpha', group(service, last).id, { after: group(service, first).id }, { version: group(service, last).version });
  assert.deepEqual(keys(), [first, last, middle]);
  assert.equal(service.nextSlice('alpha').slice.key, 's1');
  service.updateReleaseGroup(owner, 'alpha', group(service, middle).id, { after: '' });
  assert.equal(service.nextSlice('alpha').slice.key, 's2');
  // A stale version and a caller without the plan right leave the order alone.
  assert.throws(() => service.updateReleaseGroup(planner, 'alpha', group(service, last).id, { after: '' }, { version: group(service, last).version + 1 }), code(E.conflict));
  assert.throws(() => service.updateReleaseGroup(agent('conv-m', ['milestones']), 'alpha', group(service, last).id, { after: '' }), code(E.rightRequired));
  assert.throws(() => service.updateReleaseGroup(agent('conv-none'), 'alpha', group(service, last).id, { after: '' }), code(E.rightRequired));
  assert.deepEqual(keys(), [middle, first, last]);
  assert.equal(service.nextSlice('alpha').slice.key, 's2');
});

// -- rights -------------------------------------------------------------------

test('rights: the owner, an agent and a peer with the plan right write groups; others are refused', () => {
  const allowed = [['owner', owner], ['agent with slices', agent('conv-s', ['slices'])], ['peer with slices', peer('conv-p', ['slices'])]];
  const refused = [
    ['agent without rights', agent('conv-none'), E.rightRequired],
    ['agent with milestones only', agent('conv-m', ['milestones']), E.rightRequired],
    ['agent with projects only', agent('conv-pr', ['projects']), E.rightRequired],
    ['peer without slices', peer('conv-pn', ['milestones']), E.rightRequired],
    ['cli', { kind: 'cli', relayId: SELF }, E.readOnlyCaller],
    ['agent without a session', { kind: 'agent', relayId: SELF, rights: ['slices'] }, E.readOnlyCaller],
  ];
  for (const [label, actor] of allowed) {
    const { service, db } = seeded();
    const added = service.addReleaseGroup(actor, 'alpha', { key: 'r' });
    assert.equal(added.state, 'open', label);
    service.updateReleaseGroup(actor, 'alpha', 'r', { title: 'R' });
    service.setReleaseMembers(actor, 'alpha', 'r', { add: { slices: ['s1'] } });
    setMerged(db, 's1', okMerged);
    assert.equal(service.closeRelease(actor, 'alpha', 'r', { commit: RELEASE_COMMIT }).state, 'released', label);
    service.setReleaseNotes(actor, 'alpha', 'r', { notes: 'n' });
    service.addReleaseGroup(actor, 'alpha', { key: 'gone' });
    assert.equal(service.deleteReleaseGroup(actor, 'alpha', 'gone').deleted, true, label);
  }
  for (const [label, actor, expected] of refused) {
    const { service, db } = seeded();
    service.addReleaseGroup(owner, 'alpha', { key: 'r' });
    service.addReleaseGroup(owner, 'alpha', { key: 'done' });
    service.setReleaseMembers(owner, 'alpha', 'r', { add: { slices: ['s1'] } });
    service.setReleaseMembers(owner, 'alpha', 'done', { add: { slices: ['s2'] } });
    setMerged(db, 's1', okMerged);
    setMerged(db, 's2', okMerged);
    service.closeRelease(owner, 'alpha', 'done', { commit: RELEASE_COMMIT });
    assert.throws(() => service.addReleaseGroup(actor, 'alpha', { key: 'x' }), code(expected), label);
    assert.throws(() => service.updateReleaseGroup(actor, 'alpha', 'r', { title: 'x' }), code(expected), label);
    assert.throws(() => service.setReleaseMembers(actor, 'alpha', 'r', { add: { slices: ['s3'] } }), code(expected), label);
    assert.throws(() => service.closeRelease(actor, 'alpha', 'r', { commit: RELEASE_COMMIT }), code(expected), label);
    assert.throws(() => service.setReleaseNotes(actor, 'alpha', 'done', { notes: 'x' }), code(expected), label);
    assert.throws(() => service.deleteReleaseGroup(actor, 'alpha', 'r'), code(expected), label);
    assert.throws(() => service.reopenRelease(actor, 'alpha', 'done'), code(expected === E.readOnlyCaller ? expected : E.ownerOnly), label);
  }
});

// -- reads ----------------------------------------------------------------------

test('the read adds up progress and merged counts per group, and each slice names its group', () => {
  const { service, db } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'r', goal: 'ship it' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { milestones: ['m1'], slices: ['s3'] } });
  db.prepare(`UPDATE project_slices SET state = 'verified' WHERE key = 's1'`).run();
  setMerged(db, 's1', okMerged);
  setMerged(db, 's2', pendingMerged);
  service.setSliceState(owner, 'alpha', 's3', { state: 'dropped', note: 'later' });
  const view = group(service, 'r');
  assert.deepEqual(Object.keys(view), ['id', 'key', 'title', 'goal', 'state', 'position', 'version', 'createdBy', 'createdAt',
    'milestones', 'slices', 'keptOut', 'effective', 'progress', 'merged', 'open', 'release', 'notesDraft']);
  assert.equal(view.goal, 'ship it');
  assert.deepEqual(view.merged, { merged: 1, pending: 1, dropped: 1, total: 3 });
  assert.equal(view.progress.label, '1 of 2 verified');
  assert.deepEqual(view.milestones, [read(service).milestones[0].id]);
  assert.deepEqual(view.slices, [sliceOf(service, 's3').id]);
  assert.equal(view.notesDraft, '## r\n\n### First\n- One (s1)\n');
  for (const key of ['s1', 's2', 's3']) assert.equal(sliceOf(service, key).releaseGroupId, view.id, key);
});

test('a released group is frozen to what it shipped: a slice added to its milestone later is in no group; one sent back stays and is open', () => {
  const { service, db } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'r' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { milestones: ['m1'] } });
  setMerged(db, 's1', okMerged);
  service.setSliceState(owner, 'alpha', 's2', { state: 'dropped', note: 'later' });
  service.closeRelease(owner, 'alpha', 'r', { commit: RELEASE_COMMIT });
  const before = group(service, 'r');
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's4', title: 'Four' });
  const after = group(service, 'r');
  assert.deepEqual([after.effective, after.merged, after.open, after.progress, after.release], [before.effective, before.merged, before.open, before.progress, before.release]);
  assert.deepEqual(after.merged, { merged: 1, pending: 0, dropped: 1, total: 2 });
  assert.equal(sliceOf(service, 's4').releaseGroupId, null, 'in no group until it is put in one');
  assert.equal(sliceOf(service, 's1').releaseGroupId, after.id);
  // An open group takes it as before.
  service.addReleaseGroup(owner, 'alpha', { key: 'next' });
  service.setReleaseMembers(owner, 'alpha', 'next', { add: { slices: ['s4'] } });
  assert.equal(sliceOf(service, 's4').releaseGroupId, group(service, 'next').id);
  assert.deepEqual(group(service, 'r').effective, before.effective);
  // A shipped slice sent back stays in the released group and shows as open there.
  setMerged(db, 's1', null);
  db.prepare(`UPDATE project_slices SET state = 'in_progress' WHERE key = 's1'`).run();
  const sentBack = group(service, 'r');
  assert.deepEqual(sentBack.open.map((slice) => [slice.key, slice.state]), [['s1', 'in_progress']]);
  assert.deepEqual(sentBack.release.shipped.map((slice) => slice.key), ['s1']);
  // Reopened, the group is live again: its milestone's new slices join unless they are in another group.
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's5', title: 'Five' });
  service.reopenRelease(owner, 'alpha', 'r');
  assert.equal(sliceOf(service, 's5').releaseGroupId, group(service, 'r').id);
  assert.equal(sliceOf(service, 's4').releaseGroupId, group(service, 'next').id);
});

test('without migration 0084 the project reads with no groups and writes refuse plainly', () => {
  const { service } = seeded({ tables: false });
  assert.deepEqual(read(service).releaseGroups, []);
  assert.equal(sliceOf(service, 's1').releaseGroupId, null);
  assert.equal(service.nextSlice('alpha').releaseGroup, null);
  assert.throws(() => service.addReleaseGroup(owner, 'alpha', { key: 'r' }), (error) => code(E.invalid)(error) && /migration 0084/.test(error.message));
  assert.equal(service.deleteProject(owner, 'alpha', { confirm: true }).ok, true);
});

test('next_slice prefers the open groups\' slices by group place, then the rest as before', () => {
  const { service, db } = seeded();
  for (const key of ['s1', 's2', 's3']) service.setSliceState(owner, 'alpha', key, { state: 'ready' });
  assert.equal(service.nextSlice('alpha').slice.key, 's1');
  assert.equal(service.nextSlice('alpha').releaseGroup, null);
  service.addReleaseGroup(owner, 'alpha', { key: 'later' });
  service.addReleaseGroup(owner, 'alpha', { key: 'soon', after: '' });
  service.updateReleaseGroup(owner, 'alpha', 'soon', { after: '' });
  service.setReleaseMembers(owner, 'alpha', 'later', { add: { slices: ['s2'] } });
  service.setReleaseMembers(owner, 'alpha', 'soon', { add: { slices: ['s3'] } });
  let next = service.nextSlice('alpha');
  assert.equal(next.slice.key, 's3');
  assert.deepEqual(next.releaseGroup, { id: group(service, 'soon').id, key: 'soon', title: 'soon' });
  service.setSliceState(owner, 'alpha', 's3', { state: 'in_progress' });
  next = service.nextSlice('alpha');
  assert.equal(next.slice.key, 's2');
  assert.equal(next.releaseGroup.key, 'later');
  // A released group no longer ranks first: its slice, ready again, waits its turn.
  setMerged(db, 's2', okMerged);
  service.closeRelease(owner, 'alpha', 'later', { commit: RELEASE_COMMIT });
  db.prepare(`UPDATE project_slices SET state = 'ready' WHERE key = 's2'`).run();
  next = service.nextSlice('alpha');
  assert.equal(next.slice.key, 's1');
  assert.equal(next.releaseGroup, null);
  // A parked milestone's slices are still passed by, group or not.
  service.reopenRelease(owner, 'alpha', 'later');
  service.parkMilestone(owner, 'alpha', 'm1');
  next = service.nextSlice('alpha');
  assert.equal(next.slice, null);
});

test('next_slice takes the open groups in release order, whatever their stored order; a released group is passed by', () => {
  const { service, db } = seeded();
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 's4', title: 'Four' });
  for (const key of ['s1', 's2', 's3', 's4']) service.setSliceState(owner, 'alpha', key, { state: 'ready' });
  // Added oldest first, each at the top: stored (and shown) newest first.
  for (const key of ['0.9.53', '0.9.54', '0.9.55', '0.9.56']) {
    service.addReleaseGroup(owner, 'alpha', { key });
    service.updateReleaseGroup(owner, 'alpha', key, { after: '' });
  }
  assert.deepEqual(read(service).releaseGroups.map((g) => g.key), ['0.9.56', '0.9.55', '0.9.54', '0.9.53']);
  const member = { '0.9.56': 's1', '0.9.55': 's2', '0.9.54': 's3', '0.9.53': 's4' };
  for (const [key, slice] of Object.entries(member)) service.setReleaseMembers(owner, 'alpha', key, { add: { slices: [slice] } });
  let next = service.nextSlice('alpha');
  assert.equal(next.slice.key, 's4');
  assert.equal(next.releaseGroup.key, '0.9.53');
  service.setSliceState(owner, 'alpha', 's4', { state: 'in_progress' });
  assert.equal(service.nextSlice('alpha').releaseGroup.key, '0.9.54');
  // Released, 0.9.54 ranks no more: its slice, ready again, comes after the open groups'.
  setMerged(db, 's3', okMerged);
  service.closeRelease(owner, 'alpha', '0.9.54', { commit: RELEASE_COMMIT });
  db.prepare(`UPDATE project_slices SET state = 'ready' WHERE key = 's3'`).run();
  next = service.nextSlice('alpha');
  assert.equal(next.slice.key, 's2');
  assert.equal(next.releaseGroup.key, '0.9.55');
  // A key that is no version ranks after the versions, in its stored place among such keys.
  service.addReleaseGroup(owner, 'alpha', { key: 'someday' });
  service.updateReleaseGroup(owner, 'alpha', 'someday', { after: '' });
  service.setReleaseMembers(owner, 'alpha', 'someday', { add: { slices: ['s2'] } });
  assert.equal(service.nextSlice('alpha').releaseGroup.key, '0.9.56');
});

test('deleting the project takes its groups and members with it', () => {
  const { service, db } = seeded();
  service.addReleaseGroup(owner, 'alpha', { key: 'r' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { milestones: ['m1'] } });
  service.deleteProject(owner, 'alpha', { confirm: true });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM project_release_groups`).get().n, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM project_release_members`).get().n, 0);
});

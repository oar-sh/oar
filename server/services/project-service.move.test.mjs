import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { migrateSliceTarget } from '../migrations/0079-project-slice-target.mjs';
import { PROJECT_ERRORS as E, ProjectError, createProjectService } from './project-service.mjs';
import { warningsOf } from './project-warnings.mjs';

// A slice moves to another milestone of its project: it keeps its id and all
// that hangs on it; one slice.move row; the rights, the closed and parked
// milestones, and the versions follow the rules below.

const SELF = 'relay-a-instance';
const COMMIT = 'c'.repeat(40);
const DAY = 24 * 60 * 60 * 1000;
const owner = { kind: 'person' };
const agent = (conversationId, rights = []) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights, lineage: [{ relayId: SELF, conversationId }] });
const planner = agent('conv-plan', ['slices']);
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

/** Project "alpha": m1 (s1, s2, s3), m2 (t1), later (p1, parked), done (d1 dropped, closed). */
function setup() {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  migrateSliceTarget(db);
  const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
  let n = 0;
  const service = createProjectService({ db, selfRelayId: SELF, now: () => clock.now, randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}` });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  for (const [key, title] of [['m1', 'First'], ['m2', 'Second'], ['later', 'Later'], ['done', 'Done']]) service.addMilestone(owner, 'alpha', { key, title });
  for (const key of ['s1', 's2', 's3']) service.addSlice(owner, 'alpha', { milestone: 'm1', key, title: key, state: 'ready' });
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 't1', title: 't1', state: 'ready' });
  service.addSlice(owner, 'alpha', { milestone: 'later', key: 'p1', title: 'p1', state: 'ready' });
  service.addSlice(owner, 'alpha', { milestone: 'done', key: 'd1', title: 'd1' });
  service.setSliceState(owner, 'alpha', 'd1', { state: 'dropped', note: 'not needed' });
  service.closeMilestone(owner, 'alpha', 'done');
  service.parkMilestone(owner, 'alpha', 'later');
  return { db, service, clock };
}

const milestone = (service, key) => service.readProject('alpha').milestones.find((m) => m.key === key);
const keysOf = (service, key) => milestone(service, key).slices.map((slice) => slice.key);
const sliceRow = (db, key) => db.prepare('SELECT * FROM project_slices WHERE key = ?').get(key);
const historyCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
const moveRows = (db) => db.prepare(`SELECT * FROM project_history WHERE action = 'slice.move' ORDER BY seq`).all();

test('a move to another milestone keeps the slice\'s id, state, notes, links, dependencies and implementers; positions stay 1..n on both sides', () => {
  const { db, service } = setup();
  service.editSlice(owner, 'alpha', 's2', { notes: 'the notes', dependsOn: ['t1'] });
  service.addLink(owner, 'alpha', { kind: 'url', ref: 'https://example.com/spec', slice: 's2' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's2', { state: 'in_progress' });
  const before = sliceRow(db, 's2');
  const answer = service.moveSlice(planner, 'alpha', 's2', { milestone: 'm2' });
  const after = sliceRow(db, 's2');
  assert.equal(answer.sliceId, before.id);
  assert.equal(answer.milestoneId, milestone(service, 'm2').id);
  for (const field of ['id', 'key', 'title', 'state', 'notes_md', 'depends_on_json', 'claimed_json', 'implementers_json', 'implemented_json', 'verified_json', 'commit_check']) {
    assert.deepEqual(after[field], before[field], field);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_links WHERE slice_id = ?').get(before.id).n, 1);
  assert.deepEqual(milestone(service, 'm1').slices.map((s) => [s.key, s.position]), [['s1', 1], ['s3', 2]]);
  assert.deepEqual(milestone(service, 'm2').slices.map((s) => [s.key, s.position]), [['t1', 1], ['s2', 2]]);
});

test('a move writes one slice.move row: the target milestone, before and after with milestone and position, and who moved it', () => {
  const { db, service } = setup();
  const m1 = milestone(service, 'm1').id;
  const m2 = milestone(service, 'm2').id;
  const rows = historyCount(db);
  const answer = service.moveSlice(planner, 'alpha', 's1', { milestone: 'm2', after: 't1' });
  assert.equal(historyCount(db), rows + 1);
  const [row] = moveRows(db);
  assert.equal(row.seq, answer.historySeq);
  assert.equal(row.milestone_id, m2);
  assert.equal(row.slice_id, sliceRow(db, 's1').id);
  assert.deepEqual(JSON.parse(row.before_json), { milestoneId: m1, position: 1 });
  assert.deepEqual(JSON.parse(row.after_json), { milestoneId: m2, position: 2 });
  assert.equal(JSON.parse(row.actor_json).conversationId, 'conv-plan');
});

test('after names a slice of the target milestone; else the slice goes last; after itself or a slice elsewhere is refused', () => {
  const { service } = setup();
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 't2', title: 't2' });
  service.moveSlice(planner, 'alpha', 's1', { milestone: 'm2', after: 't1' });
  assert.deepEqual(keysOf(service, 'm2'), ['t1', 's1', 't2']);
  service.moveSlice(planner, 'alpha', 's2', { milestone: 'm2' });
  assert.deepEqual(keysOf(service, 'm2'), ['t1', 's1', 't2', 's2']);
  assert.throws(() => service.moveSlice(planner, 'alpha', 's3', { milestone: 'm2', after: 's3' }), code(E.invalid));
  assert.throws(() => service.moveSlice(planner, 'alpha', 's3', { milestone: 'm2', after: 'p1' }), code(E.invalid));
  assert.deepEqual(keysOf(service, 'm1'), ['s3']);
});

test('versions: a move between milestones raises the slice\'s and both milestones\'; a move within one raises only that milestone\'s', () => {
  const { service } = setup();
  const sliceVersion = (key) => service.readProject('alpha').milestones.flatMap((m) => m.slices).find((s) => s.key === key).version;
  const [v1, v2, vs] = [milestone(service, 'm1').version, milestone(service, 'm2').version, sliceVersion('s1')];
  const across = service.moveSlice(planner, 'alpha', 's1', { milestone: 'm2' });
  assert.equal(across.version, vs + 1);
  assert.equal(sliceVersion('s1'), vs + 1);
  assert.equal(milestone(service, 'm1').version, v1 + 1);
  assert.equal(milestone(service, 'm2').version, v2 + 1);
  assert.equal(across.milestoneVersion, v2 + 1);
  const within = service.moveSlice(planner, 'alpha', 't1', { milestone: 'm2', after: 's1' });
  assert.equal(within.version, sliceVersion('t1'));
  assert.equal(sliceVersion('s1'), vs + 1);
  assert.equal(milestone(service, 'm2').version, v2 + 2);
  assert.equal(milestone(service, 'm1').version, v1 + 1);
  assert.deepEqual(keysOf(service, 'm2'), ['s1', 't1']);
});

test('a move within the own milestone without after, or to where it is, is unchanged and writes nothing', () => {
  const { db, service } = setup();
  const rows = historyCount(db);
  const version = milestone(service, 'm1').version;
  assert.equal(service.moveSlice(planner, 'alpha', 's2', {}).unchanged, true);
  assert.equal(service.moveSlice(planner, 'alpha', 's2', { milestone: 'm1' }).unchanged, true);
  assert.equal(service.moveSlice(planner, 'alpha', 's2', { milestone: 'm1', after: 's1' }).unchanged, true);
  assert.equal(historyCount(db), rows);
  assert.equal(milestone(service, 'm1').version, version);
  assert.deepEqual(keysOf(service, 'm1'), ['s1', 's2', 's3']);
});

test('a closed milestone on either side refuses a move between milestones, naming the side; nothing is written', () => {
  const { db, service } = setup();
  const rows = historyCount(db);
  assert.throws(() => service.moveSlice(owner, 'alpha', 's1', { milestone: 'done' }), (error) => {
    assert.equal(error.code, E.milestoneClosed);
    assert.deepEqual(error.details, { milestoneId: milestone(service, 'done').id, side: 'to' });
    return true;
  });
  assert.throws(() => service.moveSlice(owner, 'alpha', 'd1', { milestone: 'm1' }), (error) => {
    assert.equal(error.code, E.milestoneClosed);
    assert.deepEqual(error.details, { milestoneId: milestone(service, 'done').id, side: 'from' });
    return true;
  });
  assert.equal(historyCount(db), rows);
  assert.deepEqual(keysOf(service, 'done'), ['d1']);
});

test('within a closed milestone the order may change with after, as with a reorder; it stays closed', () => {
  const { service } = setup();
  service.reopenMilestone(owner, 'alpha', 'done');
  service.addSlice(owner, 'alpha', { milestone: 'done', key: 'd2', title: 'd2' });
  service.setSliceState(owner, 'alpha', 'd2', { state: 'dropped', note: 'not needed' });
  service.closeMilestone(owner, 'alpha', 'done');
  const answer = service.moveSlice(planner, 'alpha', 'd1', { milestone: 'done', after: 'd2' });
  assert.equal(answer.unchanged, undefined);
  assert.deepEqual(keysOf(service, 'done'), ['d2', 'd1']);
  assert.equal(milestone(service, 'done').state, 'closed');
});

test('rights: slices for every move; milestones too only from an open milestone into a parked one; the owner and an import session need none', () => {
  const { service } = setup();
  assert.throws(() => service.moveSlice(agent('conv-none'), 'alpha', 's1', { milestone: 'm2' }), code(E.rightRequired));
  assert.throws(() => service.moveSlice(planner, 'alpha', 's1', { milestone: 'later' }), (error) => {
    assert.equal(error.code, E.rightRequired);
    assert.equal(error.details.right, 'milestones');
    return true;
  });
  assert.throws(() => service.moveSlice(agent('conv-ms', ['milestones']), 'alpha', 's1', { milestone: 'later' }), code(E.rightRequired), 'milestones alone is not enough');
  assert.equal(service.moveSlice(agent('conv-both', ['slices', 'milestones']), 'alpha', 's1', { milestone: 'later' }).milestoneId, milestone(service, 'later').id);
  // Out of a parked milestone, and between two parked ones: slices alone.
  assert.equal(service.moveSlice(planner, 'alpha', 's1', { milestone: 'm2' }).milestoneId, milestone(service, 'm2').id);
  service.addMilestone(owner, 'alpha', { key: 'later2', title: 'Later too' });
  service.parkMilestone(owner, 'alpha', 'later2');
  assert.equal(service.moveSlice(planner, 'alpha', 'p1', { milestone: 'later2' }).milestoneId, milestone(service, 'later2').id);
  assert.equal(service.moveSlice(owner, 'alpha', 's2', { milestone: 'later' }).milestoneId, milestone(service, 'later').id);
  assert.equal(milestone(service, 'later').state, 'parked');
  const draft = service.createProject(owner, { key: 'draft', name: 'Draft', state: 'draft' });
  const importer = { ...agent('conv-imp'), importer: true, importProjectId: draft.projectId };
  service.addMilestone(importer, 'draft', { key: 'a', title: 'A' });
  service.addMilestone(importer, 'draft', { key: 'ideas', title: 'Ideas' });
  service.addSlice(importer, 'draft', { milestone: 'a', key: 'x1', title: 'x1' });
  service.parkMilestone(importer, 'draft', 'ideas');
  assert.equal(service.moveSlice(importer, 'draft', 'x1', { milestone: 'ideas' }).unchanged, undefined);
  assert.throws(() => service.moveSlice(importer, 'alpha', 's3', { milestone: 'm2' }), code(E.rightRequired), 'outside its draft it is a plain agent');
});

test('a milestone of another project is not found; nothing moves', () => {
  const { service } = setup();
  service.createProject(owner, { key: 'beta', name: 'Beta' });
  service.addMilestone(owner, 'beta', { key: 'b1', title: 'B' });
  const foreign = service.readProject('beta').milestones[0].id;
  assert.throws(() => service.moveSlice(owner, 'alpha', 's1', { milestone: foreign }), code(E.milestoneNotFound));
  assert.throws(() => service.moveSlice(owner, 'alpha', 's1', { milestone: 'b1' }), code(E.milestoneNotFound));
  assert.deepEqual(keysOf(service, 'm1'), ['s1', 's2', 's3']);
});

test('version conflicts: a stale slice version, a stale target milestone version (with its order), and a target parked since', () => {
  const { service } = setup();
  const slice = service.readProject('alpha').milestones[0].slices[0];
  const m2 = milestone(service, 'm2');
  service.editSlice(owner, 'alpha', 's1', { notes: 'changed' });
  assert.throws(() => service.moveSlice(owner, 'alpha', 's1', { milestone: 'm2' }, { version: slice.version }), code(E.conflict));
  const fresh = service.readProject('alpha').milestones[0].slices[0];
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 't2', title: 't2' });
  assert.throws(() => service.moveSlice(owner, 'alpha', 's1', { milestone: 'm2' }, { version: fresh.version, milestoneVersion: m2.version }), (error) => {
    assert.equal(error.code, E.conflict);
    assert.equal(error.details.milestoneId, m2.id);
    assert.deepEqual(error.details.order.length, 2);
    assert.equal(error.details.state, 'open');
    return true;
  });
  const drawn = milestone(service, 'm2');
  service.parkMilestone(owner, 'alpha', 'm2');
  assert.throws(() => service.moveSlice(owner, 'alpha', 's1', { milestone: 'm2' }, { version: fresh.version, milestoneVersion: drawn.version }), (error) => {
    assert.equal(error.code, E.conflict);
    assert.equal(error.details.state, 'parked');
    return true;
  });
  assert.throws(() => service.moveSlice(owner, 'alpha', 's1', { milestone: 'm2' }, { milestoneVersion: 'x' }), code(E.invalid));
  const ok = service.moveSlice(owner, 'alpha', 's1', { milestone: 'm2' }, { version: fresh.version, milestoneVersion: milestone(service, 'm2').version });
  assert.equal(ok.milestoneId, m2.id);
});

test('a move that empties a milestone: it stays, and current, until the owner closes it; then the next one is current', () => {
  const { service } = setup();
  service.addMilestone(owner, 'alpha', { key: 'm0', title: 'Zero' });
  service.reorderMilestones(owner, 'alpha', ['m0', 'm1', 'm2', 'later', 'done']);
  service.addSlice(owner, 'alpha', { milestone: 'm0', key: 'z1', title: 'z1', state: 'ready' });
  assert.equal(service.readProject('alpha').currentMilestone.key, 'm0');
  service.moveSlice(planner, 'alpha', 'z1', { milestone: 'm1' });
  assert.deepEqual(keysOf(service, 'm0'), []);
  assert.equal(milestone(service, 'm0').state, 'open');
  assert.equal(service.readProject('alpha').currentMilestone.key, 'm0');
  assert.throws(() => service.closeMilestone(agent('conv-close', ['milestones']), 'alpha', 'm0'), code(E.ownerOnly));
  assert.equal(service.closeMilestone(owner, 'alpha', 'm0').state, 'closed');
  assert.equal(service.readProject('alpha').currentMilestone.key, 'm1');
});

test('the owner\'s refreshed Inbox card still answers after a move; a card from before a move between milestones is a conflict, one from before a move within is not', () => {
  const { service } = setup();
  service.editSlice(owner, 'alpha', 's1', { ownerVerifies: true });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: COMMIT });
  const [card] = service.inboxVerifications();
  service.moveSlice(owner, 'alpha', 's1', { milestone: 'm1', after: 's3' });
  const [within] = service.inboxVerifications();
  assert.equal(within.sliceVersion, card.sliceVersion, 'a move within keeps the version');
  service.moveSlice(owner, 'alpha', 's1', { milestone: 'm2' });
  assert.throws(() => service.decideVerification(owner, 'alpha', card.verificationId, { decision: 'verify' }, { version: card.sliceVersion }), code(E.conflict));
  const [refreshed] = service.inboxVerifications();
  assert.equal(refreshed.verificationId, card.verificationId);
  assert.equal(refreshed.sliceVersion, card.sliceVersion + 1);
  assert.equal(service.decideVerification(owner, 'alpha', refreshed.verificationId, { decision: 'verify' }, { version: refreshed.sliceVersion }).state, 'verified');
});

test('a slice in progress for long that leaves a parked milestone is stale at once (as after an unpark)', () => {
  const { service, clock } = setup();
  service.setSliceState(agent('conv-impl'), 'alpha', 'p1', { state: 'in_progress' });
  clock.now += 9 * DAY;
  const kinds = () => warningsOf({ view: service.readProject('alpha'), now: clock.now }).all.map((w) => `${w.kind}:${w.sliceKey}`);
  assert.deepEqual(kinds(), []);
  service.moveSlice(owner, 'alpha', 'p1', { milestone: 'm2' });
  assert.deepEqual(kinds(), ['stale_in_progress:p1']);
});

test('a refused move is rolled back and its write id answers the same refusal again', () => {
  const { db, service } = setup();
  const rows = historyCount(db);
  assert.throws(() => service.moveSlice(planner, 'alpha', 's1', { milestone: 'later' }, { writeId: 'w-1' }), code(E.rightRequired));
  assert.throws(() => service.moveSlice(owner, 'alpha', 's1', { milestone: 'later' }, { writeId: 'w-1' }), (error) => error.code === E.rightRequired && error.duplicate === true);
  assert.equal(historyCount(db), rows);
  assert.deepEqual(keysOf(service, 'm1'), ['s1', 's2', 's3']);
});

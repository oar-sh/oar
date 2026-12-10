import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { PROJECT_ERRORS as E, ProjectError, createProjectService } from './project-service.mjs';

// A parked milestone counts nowhere: not in the progress, never the current
// milestone, and next_slice passes its slices by.

const SELF = 'relay-a-instance';
const owner = { kind: 'person' };
const agent = (conversationId, rights = []) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights, lineage: [] });
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

/** Project "alpha": m1 (a1 ready, a2 verified), later (p1 ready, p2 in progress), m3 (c1 ready). */
function setup() {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
  let n = 0;
  const service = createProjectService({ db, selfRelayId: SELF, now: () => clock.now, randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}` });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addMilestone(owner, 'alpha', { key: 'later', title: 'Later' });
  service.addMilestone(owner, 'alpha', { key: 'm3', title: 'Third' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 'a1', title: 'One', state: 'ready' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 'a2', title: 'Two', state: 'ready' });
  service.addSlice(owner, 'alpha', { milestone: 'later', key: 'p1', title: 'Parked one', state: 'ready' });
  service.addSlice(owner, 'alpha', { milestone: 'later', key: 'p2', title: 'Parked two', state: 'ready' });
  service.addSlice(owner, 'alpha', { milestone: 'm3', key: 'c1', title: 'Three', state: 'ready' });
  service.setSliceState(agent('conv-impl'), 'alpha', 'a2', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 'a2', { state: 'implemented' });
  service.setSliceState(owner, 'alpha', 'a2', { state: 'verified', checkNote: 'checked' });
  service.setSliceState(agent('conv-impl'), 'alpha', 'p2', { state: 'in_progress' });
  return { db, service, clock };
}

const milestoneOf = (service, key) => service.readProject('alpha').milestones.find((m) => m.key === key);
const historyOf = (db, action) => db.prepare('SELECT before_json, after_json FROM project_history WHERE action = ? ORDER BY seq').all(action);

test('a parked milestone\'s slices leave the project\'s progress and the list\'s totals; its own progress stays', () => {
  const { service } = setup();
  assert.equal(service.readProject('alpha').progress.label, '1 of 5 verified');
  service.parkMilestone(owner, 'alpha', 'later');
  const read = service.readProject('alpha');
  assert.equal(read.progress.label, '1 of 3 verified');
  assert.equal(milestoneOf(service, 'later').progress.label, '0 of 2 verified');
  const list = service.listProjects();
  assert.equal(list.projects[0].progress.label, '1 of 3 verified');
  assert.deepEqual(list.totals, { verified: 1, total: 3 });
});

test('a project whose slices all sit in parked milestones counts 0 of 0: in its read, its list row and the totals, a verified one too', () => {
  const { service } = setup();
  for (const key of ['m1', 'later', 'm3']) service.parkMilestone(owner, 'alpha', key);
  const zero = { verified: 0, total: 0, dropped: 0, pendingChecks: 0, label: 'no slices' };
  assert.deepEqual(service.readProject('alpha').progress, zero);
  const list = service.listProjects();
  assert.deepEqual(list.projects[0].progress, zero);
  assert.deepEqual(list.totals, { verified: 0, total: 0 });
  assert.equal(milestoneOf(service, 'm1').progress.label, '1 of 2 verified', 'its own progress stays');
});

test('a parked milestone is never the current one: the next open milestone is', () => {
  const { service } = setup();
  service.setSliceState(owner, 'alpha', 'a1', { state: 'dropped', note: 'not needed' });
  service.closeMilestone(owner, 'alpha', 'm1');
  assert.equal(service.readProject('alpha').currentMilestone.key, 'later');
  service.parkMilestone(owner, 'alpha', 'later');
  assert.equal(service.readProject('alpha').currentMilestone.key, 'm3');
  assert.equal(service.listProjects().projects[0].currentMilestone.key, 'm3');
  service.parkMilestone(owner, 'alpha', 'm3');
  assert.equal(service.readProject('alpha').currentMilestone, null, 'only parked and closed milestones: none is current');
});

test('every milestone closed or parked: no current milestone, in the read and in the list row', () => {
  const { service } = setup();
  service.setSliceState(owner, 'alpha', 'a1', { state: 'dropped', note: 'not needed' });
  service.closeMilestone(owner, 'alpha', 'm1');
  service.parkMilestone(owner, 'alpha', 'later');
  service.parkMilestone(owner, 'alpha', 'm3');
  assert.equal(service.readProject('alpha').currentMilestone, null);
  assert.equal(service.listProjects().projects[0].currentMilestone, null);
});

test('next_slice passes a parked milestone\'s ready slices by, and does not list them as blocked', () => {
  const { service } = setup();
  service.addSlice(owner, 'alpha', { milestone: 'later', key: 'p3', title: 'Parked, blocked', state: 'ready', dependsOn: ['c1'] });
  service.setSliceState(agent('conv-impl'), 'alpha', 'a1', { state: 'in_progress' });
  service.parkMilestone(owner, 'alpha', 'later');
  const next = service.nextSlice('alpha');
  assert.equal(next.slice.key, 'c1');
  assert.deepEqual(next.blocked, []);
  service.unparkMilestone(owner, 'alpha', 'later');
  assert.equal(service.nextSlice('alpha').slice.key, 'p1');
});

test('a written dependency on a parked slice still blocks', () => {
  const { service } = setup();
  service.addSlice(owner, 'alpha', { milestone: 'm3', key: 'c2', title: 'Needs p1', state: 'ready', dependsOn: ['p1'] });
  service.setSliceState(agent('conv-impl'), 'alpha', 'a1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 'c1', { state: 'in_progress' });
  service.parkMilestone(owner, 'alpha', 'later');
  const next = service.nextSlice('alpha');
  assert.equal(next.slice, null);
  assert.deepEqual(next.blocked.map((item) => [item.slice.key, item.blockers.map((b) => `${b.key}:${b.reason}`)]), [['c2', ['p1:not_verified']]]);
});

test('close_milestone on a parked milestone is refused, even when its slices are done; nothing is written', () => {
  const { service, db } = setup();
  service.setSliceState(owner, 'alpha', 'p1', { state: 'dropped', note: 'later' });
  service.setSliceState(owner, 'alpha', 'p2', { state: 'dropped', note: 'later' });
  service.parkMilestone(owner, 'alpha', 'later');
  const rows = db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  assert.throws(() => service.closeMilestone(owner, 'alpha', 'later'), code(E.milestoneParked));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n, rows);
  assert.equal(milestoneOf(service, 'later').state, 'parked');
  service.unparkMilestone(owner, 'alpha', 'later');
  assert.equal(service.closeMilestone(owner, 'alpha', 'later').state, 'closed');
});

test('parking and unparking need the milestones right; the slices right is not enough', () => {
  const { service } = setup();
  const planner = agent('conv-plan', ['slices']);
  assert.throws(() => service.parkMilestone(planner, 'alpha', 'later'), code(E.rightRequired));
  assert.equal(milestoneOf(service, 'later').state, 'open');
  const closer = agent('conv-close', ['milestones']);
  assert.equal(service.parkMilestone(closer, 'alpha', 'later').state, 'parked');
  assert.throws(() => service.unparkMilestone(planner, 'alpha', 'later'), code(E.rightRequired));
  assert.equal(service.unparkMilestone(closer, 'alpha', 'later').state, 'open');
});

test('park and unpark write milestone.park and milestone.unpark; a repeat is unchanged and writes nothing', () => {
  const { service, db } = setup();
  const first = service.parkMilestone(owner, 'alpha', 'later');
  assert.equal(first.state, 'parked');
  const again = service.parkMilestone(owner, 'alpha', 'later');
  assert.equal(again.unchanged, true);
  assert.equal(again.version, first.version);
  service.unparkMilestone(owner, 'alpha', 'later');
  assert.equal(service.unparkMilestone(owner, 'alpha', 'later').unchanged, true);
  assert.deepEqual(historyOf(db, 'milestone.park').map((row) => [JSON.parse(row.before_json), JSON.parse(row.after_json)]), [[{ state: 'open' }, { state: 'parked' }]]);
  assert.deepEqual(historyOf(db, 'milestone.unpark').map((row) => [JSON.parse(row.before_json), JSON.parse(row.after_json)]), [[{ state: 'parked' }, { state: 'open' }]]);
});

test('a closed milestone is not parked; the owner\'s reopen leaves a parked milestone parked', () => {
  const { service, db } = setup();
  service.setSliceState(owner, 'alpha', 'a1', { state: 'dropped', note: 'not needed' });
  service.closeMilestone(owner, 'alpha', 'm1');
  assert.throws(() => service.parkMilestone(owner, 'alpha', 'm1'), code(E.milestoneClosed));
  assert.equal(milestoneOf(service, 'm1').state, 'closed');
  service.parkMilestone(owner, 'alpha', 'later');
  const reopened = service.reopenMilestone(owner, 'alpha', 'later');
  assert.equal(reopened.unchanged, true);
  assert.equal(milestoneOf(service, 'later').state, 'parked');
  assert.equal(historyOf(db, 'milestone.reopen').length, 0);
});

test('slices are added to and moved into a parked milestone; it stays parked', () => {
  const { service } = setup();
  service.parkMilestone(owner, 'alpha', 'later');
  service.addSlice(owner, 'alpha', { milestone: 'later', key: 'p3', title: 'Another idea' });
  service.moveSlice(owner, 'alpha', 'c1', { milestone: 'later' });
  const later = milestoneOf(service, 'later');
  assert.equal(later.state, 'parked');
  assert.deepEqual(later.slices.map((slice) => slice.key), ['p1', 'p2', 'p3', 'c1']);
  assert.equal(service.readProject('alpha').progress.label, '1 of 2 verified');
});

test('an import session parks a milestone of its own draft without a right', () => {
  const { service } = setup();
  const draft = service.createProject(owner, { key: 'draft', name: 'Draft', state: 'draft' });
  const importer = { ...agent('conv-imp'), importer: true, importProjectId: draft.projectId };
  service.addMilestone(importer, 'draft', { key: 'ideas', title: 'Ideas' });
  assert.equal(service.parkMilestone(importer, 'draft', 'ideas').state, 'parked');
  assert.throws(() => service.parkMilestone(importer, 'alpha', 'later'), code(E.rightRequired), 'outside its draft it is a plain agent');
});

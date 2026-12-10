import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { PROJECT_ERRORS as E, ProjectError, createProjectService } from './project-service.mjs';

// Plan stubs: an agent's ask filed as a planned slice of the project's parked
// milestone, keyed ps-NNNN; the owner's answer written into it.

const SELF = 'relay-a-instance';
const owner = { kind: 'person' };
const agent = (conversationId, rights = ['slices']) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights, lineage: [] });
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

/** Projects "alpha" (m1 open, later parked) and "beta" (b1 open, shelf parked). */
function setup() {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  let n = 0;
  const service = createProjectService({ db, selfRelayId: SELF, now: () => Date.parse('2026-12-01T10:00:00Z'), randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}` });
  for (const [key, open, parked] of [['alpha', 'm1', 'later'], ['beta', 'b1', 'shelf']]) {
    service.createProject(owner, { key, name: key });
    service.addMilestone(owner, key, { key: open, title: 'Open' });
    service.addMilestone(owner, key, { key: parked, title: 'Parked' });
    service.parkMilestone(owner, key, parked);
  }
  return { db, service };
}

const sliceOf = (service, project, key) => service.readProject(project).milestones.flatMap((m) => m.slices).find((s) => s.key === key);

test('a plan stub is a planned slice of the first parked milestone, keyed ps-0001, with the card in stub', () => {
  const { db, service } = setup();
  const filed = service.fileStub(agent('conv-a'), 'alpha', { question: 'Which cache?', detail: 'Two options.', askId: 'rask_1' });
  assert.equal(filed.key, 'ps-0001');
  assert.equal(filed.number, 1);
  assert.equal(filed.state, 'planned');
  const slice = sliceOf(service, 'alpha', 'ps-0001');
  assert.equal(slice.title, 'Which cache?');
  assert.equal(slice.notes, 'Two options.');
  assert.equal(slice.state, 'planned');
  assert.equal(service.readProject('alpha').milestones.find((m) => m.id === filed.milestoneId).key, 'later');
  assert.deepEqual(slice.stub, { number: 1, question: 'Which cache?', detail: 'Two options.', askId: 'rask_1' });
  assert.equal(sliceOf(service, 'alpha', 'm1'), undefined);
  const logged = db.prepare(`SELECT after_json FROM project_history WHERE action = 'slice.stub'`).all();
  assert.equal(logged.length, 1);
  assert.equal(JSON.parse(logged[0].after_json).key, 'ps-0001');
  // A slice not filed as a stub has none.
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 'plain', title: 'Plain' });
  assert.equal(sliceOf(service, 'alpha', 'plain').stub, null);
});

test('a long question is clipped in the title and kept whole in the stub', () => {
  const { service } = setup();
  const question = 'q'.repeat(450);
  service.fileStub(agent('conv-a'), 'alpha', { question, askId: 'rask_1' });
  const slice = sliceOf(service, 'alpha', 'ps-0001');
  assert.equal(slice.title.length, 200);
  assert.ok(slice.title.endsWith('…'));
  assert.equal(slice.stub.question, question);
});

test('a project without a parked milestone, an agent without the slices right or no question is refused; nothing is numbered', () => {
  const { db, service } = setup();
  service.createProject(owner, { key: 'gamma', name: 'gamma' });
  service.addMilestone(owner, 'gamma', { key: 'g1', title: 'Open' });
  assert.throws(() => service.fileStub(agent('conv-a'), 'gamma', { question: 'Q?' }), (error) => code(E.invalid)(error) && /park one first/.test(error.message));
  assert.throws(() => service.fileStub(agent('conv-a', []), 'alpha', { question: 'Q?' }), code(E.rightRequired));
  assert.throws(() => service.fileStub(agent('conv-a'), 'alpha', { question: '  ' }), code(E.invalid));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_stub_counter').get().n, 0);
  // The dry run checks alone.
  assert.deepEqual(service.fileStub(agent('conv-a'), 'alpha', { question: 'Q?' }, { dryRun: true }).unchanged, true);
  assert.equal(sliceOf(service, 'alpha', 'ps-0001'), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_stub_counter').get().n, 0);
});

test('the next number is past the relay counter, every ps- key of its projects and the project\'s floor', () => {
  const { service } = setup();
  assert.equal(service.fileStub(agent('conv-a'), 'alpha', { question: 'One?' }).key, 'ps-0001');
  // One counter for the relay: beta goes on from alpha's.
  assert.equal(service.fileStub(agent('conv-a'), 'beta', { question: 'Two?' }).key, 'ps-0002');
  // A ps- key written by hand in any project counts.
  service.addSlice(owner, 'beta', { milestone: 'b1', key: 'ps-0040', title: 'By hand' });
  assert.equal(service.fileStub(agent('conv-a'), 'alpha', { question: 'Three?' }).key, 'ps-0041');
  // A number given is never given again, its slice renamed or not.
  service.editSlice(owner, 'beta', 'ps-0040', { key: 'by-hand' });
  service.editSlice(owner, 'alpha', 'ps-0041', { key: 'renamed' });
  assert.equal(service.fileStub(agent('conv-a'), 'alpha', { question: 'Four?' }).key, 'ps-0042');
  // The floor: the owner's setting of a project, for numbers kept outside the tracker.
  assert.equal(service.readProject('alpha').project.stubFloor, 0);
  service.updateProject(owner, 'alpha', { stubFloor: 500 });
  assert.equal(service.readProject('alpha').project.stubFloor, 500);
  assert.equal(service.fileStub(agent('conv-a'), 'alpha', { question: 'Five?' }).key, 'ps-0501');
  // Another project's floor stays 0; the counter carries the number on.
  assert.equal(service.fileStub(agent('conv-a'), 'beta', { question: 'Six?' }).key, 'ps-0502');
  // A floor below the counter changes nothing.
  service.updateProject(owner, 'alpha', { stubFloor: 3 });
  assert.equal(service.fileStub(agent('conv-a'), 'alpha', { question: 'Seven?' }).key, 'ps-0503');
});

test('only the owner sets the stub floor, a whole number from 0', () => {
  const { service } = setup();
  assert.throws(() => service.updateProject(agent('conv-a', ['slices', 'projects']), 'alpha', { stubFloor: 10 }), code(E.ownerOnly));
  // Only a JSON number: true is not 1, and '12', '' or [3] are no numbers.
  for (const bad of [-1, 1.5, 'x', 1_000_000, true, false, '12', '', [3], {}, Number.NaN]) {
    assert.throws(() => service.updateProject(owner, 'alpha', { stubFloor: bad }), code(E.invalid), JSON.stringify(bad));
  }
  assert.equal(service.readProject('alpha').project.stubFloor, 0);
  service.updateProject(owner, 'alpha', { stubFloor: 12 });
  assert.equal(service.readProject('alpha').project.stubFloor, 12);
  // null clears it, as before.
  service.updateProject(owner, 'alpha', { stubFloor: null });
  assert.equal(service.readProject('alpha').project.stubFloor, 0);
  service.updateProject(owner, 'alpha', { stubFloor: 12 });
  service.updateProject(owner, 'alpha', { stubFloor: 0 });
  assert.equal(service.readProject('alpha').project.stubFloor, 0);
});

test('the owner\'s answer is written into the stub once, as the person; a dismissal says so', () => {
  const { db, service } = setup();
  service.fileStub(agent('conv-a'), 'alpha', { question: 'Which cache?', askId: 'rask_1' });
  service.fileStub(agent('conv-a'), 'alpha', { question: 'Which queue?', askId: 'rask_2' });
  const before = sliceOf(service, 'alpha', 'ps-0001').version;
  const answered = service.answerStub('rask_1', { answer: 'the small one', choice: 'Small' });
  assert.equal(answered.version, before + 1);
  const stub = sliceOf(service, 'alpha', 'ps-0001').stub;
  assert.equal(stub.answer, 'the small one');
  assert.equal(stub.choice, 'Small');
  assert.equal(stub.answeredAt, '2026-12-01T10:00:00.000Z');
  // Once: a second answer changes nothing.
  assert.equal(service.answerStub('rask_1', { answer: 'other' }).unchanged, true);
  assert.equal(sliceOf(service, 'alpha', 'ps-0001').stub.answer, 'the small one');
  service.answerStub('rask_2', { dismissed: true });
  const dismissed = sliceOf(service, 'alpha', 'ps-0002').stub;
  assert.equal(dismissed.dismissed, true);
  assert.equal(dismissed.answer, undefined);
  const row = db.prepare(`SELECT actor_json FROM project_history WHERE action = 'slice.stub_answer' ORDER BY seq LIMIT 1`).get();
  assert.equal(JSON.parse(row.actor_json).kind, 'person');
  // A card no stub holds: nothing to write.
  assert.equal(service.answerStub('rask_other', { answer: 'x' }), null);
  assert.equal(service.answerStub('', { answer: 'x' }), null);
});

test('an answer reaches the stub of a done project; an archived one refuses it', () => {
  const { service } = setup();
  service.fileStub(agent('conv-a'), 'alpha', { question: 'One?', askId: 'rask_1' });
  service.fileStub(agent('conv-a'), 'beta', { question: 'Two?', askId: 'rask_2' });
  service.updateProject(owner, 'alpha', { state: 'done' });
  service.answerStub('rask_1', { answer: 'yes' });
  assert.equal(sliceOf(service, 'alpha', 'ps-0001').stub.answer, 'yes');
  service.updateProject(owner, 'beta', { archived: true });
  assert.throws(() => service.answerStub('rask_2', { answer: 'yes' }), code(E.archived));
});

test('stubAnswerBlock: an archived or moving project blocks the answer with its code and what to do; otherwise null', () => {
  const { db, service } = setup();
  service.fileStub(agent('conv-a'), 'alpha', { question: 'One?', askId: 'rask_1' });
  service.fileStub(agent('conv-a'), 'beta', { question: 'Two?', askId: 'rask_2' });
  // An open project, a done one, an unknown card, no card: nothing blocks.
  assert.equal(service.stubAnswerBlock('rask_1'), null);
  service.updateProject(owner, 'alpha', { state: 'done' });
  assert.equal(service.stubAnswerBlock('rask_1'), null);
  assert.equal(service.stubAnswerBlock('rask_other'), null);
  assert.equal(service.stubAnswerBlock(''), null);
  const betaId = service.readProject('beta').project.id;
  service.updateProject(owner, 'beta', { archived: true });
  assert.deepEqual(service.stubAnswerBlock('rask_2'), {
    code: E.archived,
    message: 'This card is plan stub ps-0002 of project beta, which is archived: unarchive the project to answer, or dismiss the card.',
    projectId: betaId,
    sliceKey: 'ps-0002',
  });
  // Moving (archived or not): try again shortly.
  db.prepare('UPDATE projects SET moving_at = ? WHERE id = ?').run('2026-12-01T10:00:00.000Z', betaId);
  const moving = service.stubAnswerBlock('rask_2');
  assert.equal(moving.code, E.moving);
  assert.equal(moving.message, 'This card is plan stub ps-0002 of project beta, which is moving to another relay: try again shortly.');
  db.prepare('UPDATE projects SET moving_at = NULL WHERE id = ?').run(betaId);
  service.updateProject(owner, 'beta', { archived: false });
  assert.equal(service.stubAnswerBlock('rask_2'), null);
  // An answered stub blocks nothing (the card is closed already).
  service.answerStub('rask_2', { answer: 'yes' });
  service.updateProject(owner, 'beta', { archived: true });
  assert.equal(service.stubAnswerBlock('rask_2'), null);
});

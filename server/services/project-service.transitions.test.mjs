import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import {
  PROJECT_ERRORS,
  ProjectError,
  SLICE_STATES,
  SLICE_TRANSITIONS,
  createProjectService,
  sliceTransitionRule,
} from './project-service.mjs';

// Every pair of slice states, tried by each kind of caller. The slice was
// claimed and implemented by another session (conv-impl); the caller under
// test is conv-other (or the person, or the cli token).

const SELF = 'relay-a-instance';
const OTHER_RELAY = 'relay-b-instance';
const COMMIT = 'a'.repeat(40);

const ACTORS = {
  agent: { kind: 'agent', relayId: SELF, conversationId: 'conv-other', relayName: 'relay A', rights: [], lineage: [] },
  agentSlices: { kind: 'agent', relayId: SELF, conversationId: 'conv-other', relayName: 'relay A', rights: ['slices'], lineage: [] },
  person: { kind: 'person' },
  peer: { kind: 'peer', relayId: OTHER_RELAY, conversationId: 'conv-other', relayName: 'relay B', rights: [], lineage: [] },
  cli: { kind: 'cli', relayId: SELF },
};
const KINDS = Object.keys(ACTORS);
const implementer = { kind: 'agent', relayId: SELF, conversationId: 'conv-impl', relayName: 'relay A', rights: [], lineage: [] };
const owner = ACTORS.person;

const E = PROJECT_ERRORS;
const OK = 'ok';
const SAME = 'unchanged';
const RO = E.readOnlyCaller;

// [agent, agentSlices, person, peer]; the cli token is refused on every pair.
const all = (value) => [value, value, value, value];
const MATRIX = {
  'planned>planned': all(SAME),
  'planned>ready': all(OK),
  'planned>in_progress': all(OK),
  'planned>implemented': all(E.transition),
  'planned>verified': all(E.transition),
  'planned>dropped': [E.rightRequired, OK, OK, E.rightRequired],

  'ready>planned': all(OK),
  'ready>ready': all(SAME),
  'ready>in_progress': all(OK),
  'ready>implemented': all(E.transition),
  'ready>verified': all(E.transition),
  'ready>dropped': [E.rightRequired, OK, OK, E.rightRequired],

  'in_progress>planned': all(E.transition),
  'in_progress>ready': [E.notClaimer, E.notClaimer, OK, E.notClaimer],
  // conv-impl holds the claim: another session's claim is refused; the person's is unchanged.
  'in_progress>in_progress': [E.claimed, E.claimed, SAME, E.claimed],
  // Anyone sets implemented, whoever holds the claim.
  'in_progress>implemented': all(OK),
  'in_progress>verified': all(E.transition),
  'in_progress>dropped': [E.rightRequired, OK, OK, E.rightRequired],

  'implemented>planned': all(E.transition),
  'implemented>ready': all(E.transition),
  'implemented>in_progress': all(OK),
  // Another session's implemented evidence: a correction, with the right to plan and a note.
  'implemented>implemented': [E.rightRequired, OK, OK, E.rightRequired],
  'implemented>verified': all(OK),
  'implemented>dropped': [E.rightRequired, OK, OK, E.rightRequired],

  'verified>planned': all(E.transition),
  'verified>ready': all(E.transition),
  'verified>in_progress': [E.ownerOnly, E.ownerOnly, OK, E.ownerOnly],
  'verified>implemented': [E.ownerOnly, E.ownerOnly, OK, E.ownerOnly],
  'verified>verified': all(SAME),
  'verified>dropped': all(E.reopenFirst),

  'dropped>planned': [E.rightRequired, OK, OK, E.rightRequired],
  'dropped>ready': all(E.transition),
  'dropped>in_progress': all(E.transition),
  'dropped>implemented': all(E.transition),
  'dropped>verified': all(E.transition),
  'dropped>dropped': all(SAME),
};

function sliceIn(state) {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  let n = 0;
  const service = createProjectService({ db, selfRelayId: SELF, randomId: (prefix) => `${prefix}${(n += 1)}`, now: () => Date.parse('2026-12-01T10:00:00Z') + n });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  const move = (actor, to, extra = {}) => service.setSliceState(actor, 'alpha', 's1', { state: to, note: 'set up', ...extra });
  const paths = {
    planned: [],
    ready: [[owner, 'ready']],
    in_progress: [[implementer, 'in_progress']],
    implemented: [[implementer, 'in_progress'], [implementer, 'implemented']],
    verified: [[implementer, 'in_progress'], [implementer, 'implemented'], [owner, 'verified', { checkNote: 'looked at it' }]],
    dropped: [[owner, 'dropped']],
  };
  for (const [actor, to, extra] of paths[state]) move(actor, to, extra);
  return { service, db };
}

test('the table is the review\'s, row for row', () => {
  assert.equal(SLICE_TRANSITIONS.length, 12);
  assert.equal(sliceTransitionRule('verified', 'dropped'), null);
  assert.equal(sliceTransitionRule('planned', 'implemented'), null);
  assert.equal(sliceTransitionRule('dropped', 'planned').who, 'slices');
  assert.equal(sliceTransitionRule('in_progress', 'ready').who, 'claimer');
  assert.equal(sliceTransitionRule('verified', 'in_progress').who, 'person');
  assert.deepEqual(Object.keys(MATRIX).length, SLICE_STATES.length ** 2);
});

for (const from of SLICE_STATES) {
  for (const to of SLICE_STATES) {
    test(`${from} → ${to}, by each kind of caller`, () => {
      const expected = [...MATRIX[`${from}>${to}`], RO];
      KINDS.forEach((kind, index) => {
        const { service, db } = sliceIn(from);
        const rowsBefore = db.prepare(`SELECT COUNT(*) AS n FROM project_history`).get().n;
        const want = expected[index];
        const attempt = () => service.setSliceState(ACTORS[kind], 'alpha', 's1', {
          state: to,
          note: 'because',
          checkNote: 'checked the diff',
          commit: COMMIT,
        });
        const label = `${from} → ${to} by ${kind}`;
        if (want === OK) {
          const answer = attempt();
          assert.equal(answer.state, to, label);
          assert.ok(answer.historySeq > 0, label);
          assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM project_history`).get().n, rowsBefore + 1, `${label}: one history row`);
        } else if (want === SAME) {
          const answer = attempt();
          assert.equal(answer.unchanged, true, label);
          assert.equal(answer.state, from, label);
          assert.equal(answer.historySeq, null, label);
          assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM project_history`).get().n, rowsBefore, `${label}: no history row`);
        } else {
          assert.throws(attempt, (error) => error instanceof ProjectError && error.code === want, label);
          assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM project_history`).get().n, rowsBefore, `${label}: nothing written`);
          assert.equal(db.prepare(`SELECT state FROM project_slices`).get().state, from, `${label}: state kept`);
        }
      });
    });
  }
}

test('notes: the rows that need one refuse without it', () => {
  const cases = [
    ['in_progress', 'ready', owner],
    ['implemented', 'in_progress', ACTORS.agent],
    ['planned', 'dropped', ACTORS.agentSlices],
    ['verified', 'in_progress', owner],
    ['verified', 'implemented', owner],
  ];
  for (const [from, to, actor] of cases) {
    const { service } = sliceIn(from);
    assert.throws(() => service.setSliceState(actor, 'alpha', 's1', { state: to }),
      (error) => error.code === E.noteRequired, `${from} → ${to}`);
  }
});

test('the claimer gives its slice back; claim and implementers clear on ready', () => {
  const { service } = sliceIn('in_progress');
  let slice = service.readProject('alpha').milestones[0].slices[0];
  assert.equal(slice.claimed.conversationId, 'conv-impl');
  service.setSliceState(implementer, 'alpha', 's1', { state: 'implemented' });
  service.setSliceState(ACTORS.agent, 'alpha', 's1', { state: 'in_progress', note: 'tests fail' });
  service.setSliceState(ACTORS.agent, 'alpha', 's1', { state: 'ready', note: 'giving it back' });
  slice = service.readProject('alpha').milestones[0].slices[0];
  assert.equal(slice.claimed, null);
  assert.deepEqual(slice.implementers, []);
});

const historyRows = (db) => db.prepare(`SELECT COUNT(*) AS n FROM project_history`).get().n;
const sliceOf = (service) => service.readProject('alpha').milestones[0].slices[0];

// The refusal of a claim another session holds: 409 with the holder, nothing written.
function claimedBy(holder) {
  return (error) => {
    assert.ok(error instanceof ProjectError, String(error));
    assert.equal(error.code, E.claimed);
    assert.equal(error.status, 409);
    assert.equal(error.details.state, 'in_progress');
    assert.deepEqual(error.details.holder, holder);
    return true;
  };
}

test('ready → in_progress raced: the second session gets PROJECT_CLAIMED naming the holder; the holder claiming again is unchanged', () => {
  const { service, db } = sliceIn('ready');
  // Both read the slice ready; conv-impl's claim lands first.
  service.setSliceState(implementer, 'alpha', 's1', { state: 'in_progress' });
  const since = sliceOf(service).claimed.at;
  assert.ok(since);
  const rows = historyRows(db);
  const version = sliceOf(service).version;
  for (const late of [ACTORS.agent, ACTORS.agentSlices, ACTORS.peer]) {
    assert.throws(() => service.setSliceState(late, 'alpha', 's1', { state: 'in_progress' }),
      claimedBy({ relayId: SELF, conversationId: 'conv-impl', since }), late.kind);
  }
  assert.equal(historyRows(db), rows, 'nothing written');
  assert.equal(sliceOf(service).version, version);
  assert.equal(sliceOf(service).claimed.conversationId, 'conv-impl');

  const again = service.setSliceState(implementer, 'alpha', 's1', { state: 'in_progress' });
  assert.equal(again.unchanged, true);
  assert.equal(again.state, 'in_progress');
  assert.equal(historyRows(db), rows);
  assert.equal(sliceOf(service).claimed.at, since, 'the claim keeps its time');
});

test('a holder on another relay is named by relay and session only (its title is not known); the same session id here is another session', () => {
  const { service } = sliceIn('ready');
  service.setSliceState(ACTORS.peer, 'alpha', 's1', { state: 'in_progress' });
  const since = sliceOf(service).claimed.at;
  // ACTORS.agent has the peer's conversation id, on this relay.
  assert.throws(() => service.setSliceState(ACTORS.agent, 'alpha', 's1', { state: 'in_progress' }), (error) => {
    claimedBy({ relayId: OTHER_RELAY, conversationId: 'conv-other', since })(error);
    assert.equal('title' in error.details.holder, false);
    return true;
  });
  assert.equal(service.setSliceState(ACTORS.peer, 'alpha', 's1', { state: 'in_progress' }).unchanged, true);
});

test('a holder on this relay is named by its title too, when its session has one', () => {
  const { service, db } = sliceIn('ready');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT)`);
  db.prepare(`INSERT INTO conversations (id, title) VALUES (?, ?)`).run('conv-impl', 'Build the parser');
  service.setSliceState(implementer, 'alpha', 's1', { state: 'in_progress' });
  const since = sliceOf(service).claimed.at;
  assert.throws(() => service.setSliceState(ACTORS.agent, 'alpha', 's1', { state: 'in_progress' }),
    claimedBy({ relayId: SELF, conversationId: 'conv-impl', since, title: 'Build the parser' }));
});

test('implemented → in_progress by a second session after another reopened it: refused while that one holds the claim', () => {
  const { service, db } = sliceIn('implemented');
  // The implementer's claim record stays on an implemented slice but holds nothing.
  assert.equal(sliceOf(service).claimed.conversationId, 'conv-impl');
  const read = sliceOf(service).version;
  const reopened = service.setSliceState(ACTORS.agent, 'alpha', 's1', { state: 'in_progress', note: 'tests fail' });
  assert.equal(reopened.state, 'in_progress');
  const since = sliceOf(service).claimed.at;
  const rows = historyRows(db);
  const third = { ...implementer, conversationId: 'conv-third' };
  // It read the slice implemented: without a version the claim is refused,
  // with the version it read the write is a conflict first.
  assert.throws(() => service.setSliceState(third, 'alpha', 's1', { state: 'in_progress', note: 'tests fail too' }),
    claimedBy({ relayId: SELF, conversationId: 'conv-other', since }));
  assert.throws(() => service.setSliceState(third, 'alpha', 's1', { state: 'in_progress', note: 'tests fail too' }, { version: read }),
    (error) => error.code === E.conflict);
  assert.throws(() => service.setSliceState(implementer, 'alpha', 's1', { state: 'in_progress', note: 'mine again' }),
    claimedBy({ relayId: SELF, conversationId: 'conv-other', since }), 'the earlier claimer too');
  assert.equal(historyRows(db), rows);
  assert.equal(sliceOf(service).claimed.conversationId, 'conv-other');
});

test('in_progress → implemented stays open to anyone while another session holds the claim', () => {
  const { service } = sliceIn('in_progress');
  const third = { ...implementer, conversationId: 'conv-third' };
  const answer = service.setSliceState(third, 'alpha', 's1', { state: 'implemented' });
  assert.equal(answer.state, 'implemented');
  assert.equal(sliceOf(service).implemented.conversationId, 'conv-third');
  assert.equal(sliceOf(service).claimed.conversationId, 'conv-impl', 'the claim record is left as it was');
});

test('the claimer or the person gives the slice back: the claim clears, and another session may claim it then', () => {
  for (const [label, by] of [['the claimer', implementer], ['the person', owner]]) {
    const { service } = sliceIn('in_progress');
    assert.throws(() => service.setSliceState(ACTORS.agent, 'alpha', 's1', { state: 'ready', note: 'not mine' }), (error) => error.code === E.notClaimer, label);
    assert.equal(service.setSliceState(by, 'alpha', 's1', { state: 'ready', note: 'giving it back' }).state, 'ready', label);
    assert.equal(sliceOf(service).claimed, null, label);
    assert.equal(service.setSliceState(ACTORS.agent, 'alpha', 's1', { state: 'in_progress' }).state, 'in_progress', label);
    assert.equal(sliceOf(service).claimed.conversationId, 'conv-other', label);
  }
});

test('the implementer updates its own evidence with a new history row; without new evidence it is unchanged', () => {
  const { service } = sliceIn('implemented');
  const first = service.setSliceState(implementer, 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  assert.equal(first.state, 'implemented');
  assert.ok(first.historySeq);
  assert.equal(service.readProject('alpha').milestones[0].slices[0].implemented.commit, COMMIT);
  const again = service.setSliceState(implementer, 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  assert.equal(again.unchanged, true);
});

test('draft and done projects refuse agents; a paused one takes their writes', () => {
  for (const [state, code] of [['done', E.done], ['paused', null]]) {
    const { service } = sliceIn('planned');
    service.updateProject(owner, 'alpha', { state });
    const attempt = () => service.setSliceState(ACTORS.agent, 'alpha', 's1', { state: 'ready' });
    if (code) assert.throws(attempt, (error) => error.code === code, state);
    else assert.equal(attempt().state, 'ready');
    assert.equal(service.setSliceState(owner, 'alpha', 's1', { state: 'ready' }).state, 'ready', `the person writes to a ${state} project`);
  }
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  const service = createProjectService({ db, selfRelayId: SELF });
  service.createProject(owner, { key: 'draft-one', name: 'Draft', state: 'draft' });
  service.addMilestone(owner, 'draft-one', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'draft-one', { milestone: 'm1', key: 's1', title: 'One' });
  assert.throws(() => service.setSliceState(ACTORS.agent, 'draft-one', 's1', { state: 'ready' }), (error) => error.code === E.draft);
  assert.throws(() => service.createProject(ACTORS.agent, { key: 'draft-two', name: 'D', state: 'draft' }, {}), (error) => error.code === E.ownerOnly || error.code === E.rightRequired);
});

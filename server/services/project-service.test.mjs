import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects, PROJECT_TABLES } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import {
  HISTORY_TEXT_CLIP,
  PROJECT_ERRORS,
  ProjectError,
  actorKindOf,
  createProjectService,
  isValidBranchName,
  progressOf,
  stripRepoUrl,
} from './project-service.mjs';

const SELF = 'relay-a-instance';
const OTHER_RELAY = 'relay-b-instance';
const COMMIT = 'b'.repeat(40);
const E = PROJECT_ERRORS;

const owner = { kind: 'person' };
const agent = (conversationId, rights = []) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights, lineage: [] });
const peer = (conversationId, rights = []) => ({ kind: 'peer', relayId: OTHER_RELAY, conversationId, relayName: 'relay B', rights, lineage: [] });
const cli = { kind: 'cli', relayId: SELF };
const worker = agent('conv-worker', ['slices', 'milestones', 'projects']);

function setup({ onChange = null, start = Date.parse('2026-12-01T10:00:00Z') } = {}) {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  const clock = { now: start };
  let n = 0;
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => clock.now,
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
    onChange,
  });
  return { db, service, clock };
}

function seeded(options = {}) {
  const ctx = setup(options);
  ctx.service.createProject(owner, { key: 'alpha', name: 'Alpha', repo: options.repo });
  ctx.service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  ctx.service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  return ctx;
}

const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;
const historyCount = (db) => db.prepare(`SELECT COUNT(*) AS n FROM project_history`).get().n;
const sliceRow = (db, key) => db.prepare(`SELECT * FROM project_slices WHERE key = ?`).get(key);

function verifiedBy(service, key, implementerId = 'conv-impl') {
  service.setSliceState(agent(implementerId), 'alpha', key, { state: 'in_progress' });
  service.setSliceState(agent(implementerId), 'alpha', key, { state: 'implemented' });
  service.setSliceState(owner, 'alpha', key, { state: 'verified', checkNote: 'checked' });
}

// --- the service's frame --------------------------------------------------

test('it needs this relay\'s instance id; a person acts with it, a peer with its own', () => {
  assert.throws(() => createProjectService({ db: new Database(':memory:') }), /selfRelayId/);
  const { service } = seeded();
  service.setSliceState(peer('conv-far'), 'alpha', 's1', { state: 'ready' });
  const history = service.readHistory('alpha').entries;
  assert.deepEqual(history[0].actor, { kind: 'person', relayId: SELF, conversationId: null, calledAs: null, relayName: '' });
  assert.deepEqual(history.at(-1).actor, { kind: 'agent', relayId: OTHER_RELAY, conversationId: 'conv-far', calledAs: null, relayName: 'relay B' });
});

test('a note appended by a paired relay\'s agent is signed with its relay alone; the history keeps its session', () => {
  const { service } = seeded();
  service.appendSliceNote(peer('conv-far'), 'alpha', 's1', 'From afar.');
  service.appendSliceNote(agent('conv-near'), 'alpha', 's1', 'From here.');
  const notes = service.readProject('alpha').milestones[0].slices[0].notes;
  assert.equal(notes, '_2026-12-01 10:00Z, agent on relay B:_ From afar.\n\n_2026-12-01 10:00Z, agent conv-near on relay A:_ From here.');
  const appended = service.readHistory('alpha').entries.filter((row) => row.after?.appended);
  assert.deepEqual(appended[0].actor, { kind: 'agent', relayId: OTHER_RELAY, conversationId: 'conv-far', calledAs: null, relayName: 'relay B' });
});

test('answers carry state, version and historySeq; onChange runs after commit, not on refusals or no-ops', () => {
  const changes = [];
  const { service, db } = seeded({ onChange: (change) => changes.push({ ...change, rows: historyCount(db) }) });
  changes.length = 0;
  const answer = service.setSliceState(worker, 'alpha', 's1', { state: 'ready' });
  assert.deepEqual({ state: answer.state, version: answer.version }, { state: 'ready', version: 2 });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].historySeq, answer.historySeq);
  assert.equal(changes[0].rows, historyCount(db), 'called once the rows are in');
  service.setSliceState(worker, 'alpha', 's1', { state: 'ready' });
  assert.throws(() => service.setSliceState(worker, 'alpha', 's1', { state: 'verified' }), code(E.transition));
  assert.equal(changes.length, 1);
});

test('writes nested in one transaction notify once, after the outermost commit, and not at all on rollback', () => {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  const changes = [];
  let verifications = 0;
  let n = 0;
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => Date.parse('2026-12-01T10:00:00Z'),
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
    onChange: (change) => changes.push({ seq: change.historySeq, open: db.inTransaction }),
    onVerificationsChange: () => { verifications += db.inTransaction ? 100 : 1; },
  });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  for (const key of ['s1', 's2', 's3']) {
    service.addSlice(owner, 'alpha', { milestone: 'm1', key, title: key });
    service.setSliceState(agent('conv-impl'), 'alpha', key, { state: 'in_progress' });
    service.setSliceState(agent('conv-impl'), 'alpha', key, { state: 'implemented' });
    const slice = sliceRow(db, key);
    db.prepare(`INSERT INTO project_verifications (id, project_id, slice_id, slice_version, evidence_json, requested_by_json, state, created_at)
      VALUES (?, ?, ?, ?, '{}', '{}', 'pending', 'now')`).run(`vrf_${key}`, slice.project_id, slice.id, slice.version);
  }
  changes.length = 0;
  verifications = 0;

  // Two writes (each withdrawing a pending verification) inside one transaction.
  service.transact(() => {
    service.setSliceState(owner, 'alpha', 's1', { state: 'dropped', note: 'not needed' });
    service.setSliceState(owner, 'alpha', 's2', { state: 'dropped', note: 'not needed' });
    assert.deepEqual(changes, [], 'nothing before the commit');
    assert.equal(verifications, 0);
  }, { immediate: true });
  assert.equal(changes.length, 2);
  assert.ok(changes.every((change) => change.open === false), 'after the commit');
  assert.equal(verifications, 1, 'the verification listener once');

  // The outer transaction fails: nothing fires and nothing stays.
  changes.length = 0;
  verifications = 0;
  const before = historyCount(db);
  assert.throws(() => service.transact(() => {
    service.setSliceState(owner, 'alpha', 's3', { state: 'dropped', note: 'not needed' });
    throw new Error('outer fails');
  }), /outer fails/);
  assert.deepEqual(changes, []);
  assert.equal(verifications, 0);
  assert.equal(historyCount(db), before);
  assert.equal(sliceRow(db, 's3').state, 'implemented');

  // An inner write that fails, caught by the outer: only the outer's fires.
  service.transact(() => {
    service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's4', title: 'Four' });
    try {
      service.transact(() => {
        service.setSliceState(owner, 'alpha', 's3', { state: 'dropped', note: 'not needed' });
        throw new Error('inner fails');
      });
    } catch {}
  });
  assert.equal(changes.length, 1);
  assert.equal(verifications, 0, 'the inner withdrawal was rolled back');
  assert.equal(sliceRow(db, 's3').state, 'implemented');
  assert.equal(db.prepare(`SELECT state FROM project_verifications WHERE id = 'vrf_s3'`).get().state, 'pending');
});

test('a version from before a write gets 409 with the winner', () => {
  const { service } = seeded();
  service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'ready' }, { version: 1 });
  assert.throws(() => service.setSliceState(agent('conv-b'), 'alpha', 's1', { state: 'in_progress' }, { version: 1 }), (error) => {
    assert.equal(error.code, E.conflict);
    assert.equal(error.status, 409);
    assert.equal(error.details.state, 'ready');
    assert.equal(error.details.version, 2);
    assert.equal(error.details.by.conversationId, 'conv-a');
    assert.ok(error.details.at);
    return true;
  });
  assert.equal(service.setSliceState(agent('conv-b'), 'alpha', 's1', { state: 'in_progress' }, { version: 2 }).version, 3);
});

test('a slice conflict carries the whole slice as it is now and says who changed it, when, and to re-read', () => {
  const { service, clock, db } = seeded();
  clock.now += 60 * 1000;
  service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'ready' }, { version: 1 });
  const rows = historyCount(db);
  assert.throws(() => service.setSliceState(agent('conv-b'), 'alpha', 's1', { state: 'in_progress' }, { version: 1 }), (error) => {
    assert.equal(error.code, E.conflict);
    assert.equal(error.status, 409);
    assert.equal(error.details.at, '2026-12-01T10:01:00.000Z');
    assert.equal(error.message, 'the slice changed since version 1 (now 2): changed by session conv-a on relay "relay A" at 2026-12-01T10:01:00.000Z; the slice as it is now is in details.slice: if your change still holds, retry with version 2');
    const { slice } = error.details;
    assert.equal(slice.id, sliceRow(db, 's1').id);
    assert.deepEqual({ key: slice.key, title: slice.title, state: slice.state, version: slice.version, claimed: slice.claimed },
      { key: 's1', title: 'One', state: 'ready', version: 2, claimed: null });
    return true;
  });
  assert.equal(historyCount(db), rows);

  // The owner's change is named as the owner's.
  clock.now += 60 * 1000;
  service.editSlice(owner, 'alpha', 's1', { notes: 'dig deeper' });
  assert.throws(() => service.setSliceState(agent('conv-b'), 'alpha', 's1', { state: 'in_progress' }, { version: 2 }), (error) => {
    assert.equal(error.code, E.conflict);
    assert.equal(error.message, 'the slice changed since version 2 (now 3): changed by the owner at 2026-12-01T10:02:00.000Z; the slice as it is now is in details.slice: if your change still holds, retry with version 3');
    assert.equal(error.details.slice.notes, 'dig deeper');
    return true;
  });
  // The person reads it on the projects page: plain words, no agent retry recipe.
  assert.throws(() => service.editSlice(owner, 'alpha', 's1', { title: 'Late' }, { version: 2 }), (error) => {
    assert.equal(error.code, E.conflict);
    assert.equal(error.message, 'the slice was changed by the owner at 2026-12-01T10:02:00.000Z after this page showed it, so your change was not saved: the page now shows it as it is; make your change again if it still holds');
    assert.equal(error.details.slice.version, 3);
    return true;
  });
});

test('a repeated write id answers the first outcome once, also when its version is stale now', () => {
  const { service, db } = seeded();
  const first = service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'ready' }, { version: 1, writeId: 'w-1' });
  const rows = historyCount(db);
  const again = service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'ready' }, { version: 1, writeId: 'w-1' });
  assert.equal(again.duplicate, true);
  assert.deepEqual({ ...again, duplicate: undefined }, { ...first, duplicate: undefined });
  service.setSliceState(agent('conv-b'), 'alpha', 's1', { state: 'in_progress' });
  const late = service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'ready' }, { version: 1, writeId: 'w-1' });
  assert.equal(late.duplicate, true);
  assert.equal(late.state, 'ready');
  assert.equal(historyCount(db), rows + 1, 'only the other write added a row');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM project_history WHERE write_id = 'w-1'`).get().n, 1);
});

test('a repeated create write id answers the first project, also under another key; one project is made', () => {
  const { service, db } = setup();
  const first = service.createProject(worker, { key: 'alpha', name: 'Alpha' }, { writeId: 'w-create' });
  const rows = historyCount(db);
  const sameKey = service.createProject(worker, { key: 'alpha', name: 'Alpha' }, { writeId: 'w-create' });
  const otherKey = service.createProject(worker, { key: 'beta', name: 'Beta' }, { writeId: 'w-create' });
  for (const again of [sameKey, otherKey]) {
    assert.equal(again.duplicate, true);
    assert.equal(again.projectId, first.projectId);
    assert.equal(again.key, 'alpha');
  }
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM projects`).get().n, 1);
  assert.equal(historyCount(db), rows, 'a repeat writes nothing');
  // The same id used by another kind of write is not a create's.
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' }, { writeId: 'w-other' });
  assert.equal(service.createProject(worker, { key: 'gamma', name: 'Gamma' }, { writeId: 'w-other' }).duplicate, undefined);
});

test('a person from another relay is refused; a person without a relay id is this relay\'s', () => {
  const { service } = seeded();
  assert.throws(() => service.setSliceState({ kind: 'person', relayId: OTHER_RELAY }, 'alpha', 's1', { state: 'ready' }), code(E.invalid));
  assert.throws(() => service.createProject({ kind: 'person', relayId: OTHER_RELAY }, { key: 'beta', name: 'Beta' }), code(E.invalid));
  assert.equal(service.setSliceState({ kind: 'person', relayId: SELF }, 'alpha', 's1', { state: 'ready' }).state, 'ready');
  assert.equal(service.setSliceState({ kind: 'person' }, 'alpha', 's1', { state: 'planned' }).state, 'planned');
  assert.equal(service.readHistory('alpha').entries.at(-1).actor.relayId, SELF);
});

test('viaRelayId: the person from a paired relay\'s page is stored with via; any other kind, or a via naming this relay, is refused', () => {
  const { service, db } = seeded();
  const rows = historyCount(db);
  for (const actor of [
    { ...agent('conv-a', ['slices']), viaRelayId: OTHER_RELAY },
    { ...peer('conv-b', ['slices']), viaRelayId: OTHER_RELAY },
    { ...cli, viaRelayId: OTHER_RELAY },
    { kind: 'person', viaRelayId: SELF },
  ]) {
    assert.throws(() => service.setSliceState(actor, 'alpha', 's1', { state: 'ready' }),
      (error) => error instanceof ProjectError && error.code === E.invalid && error.details?.field === 'actor.viaRelayId', actor.kind);
  }
  assert.equal(historyCount(db), rows, 'a refused actor writes nothing');
  assert.equal(sliceRow(db, 's1').state, 'planned');
  assert.equal(service.setSliceState({ kind: 'person', viaRelayId: OTHER_RELAY, relayName: 'relay B' }, 'alpha', 's1', { state: 'ready' }).state, 'ready');
  const stored = service.readHistory('alpha').entries.at(-1).actor;
  assert.equal(stored.relayId, SELF, 'still this relay\'s person');
  assert.equal(stored.via, OTHER_RELAY, 'actorRecord keeps via');
});

test('a refused write id stays refused on repeat; a moving project is not stored', () => {
  const { service, db } = seeded();
  assert.throws(() => service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'verified' }, { writeId: 'w-2' }), code(E.transition));
  assert.throws(() => service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'verified' }, { writeId: 'w-2' }),
    (error) => error.code === E.transition && error.duplicate === true);
  db.prepare(`UPDATE projects SET moving_at = 'now'`).run();
  assert.throws(() => service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'ready' }, { writeId: 'w-3' }), code(E.moving));
  db.prepare(`UPDATE projects SET moving_at = NULL`).run();
  assert.equal(service.setSliceState(agent('conv-a'), 'alpha', 's1', { state: 'ready' }, { writeId: 'w-3' }).state, 'ready');
});

test('write outcomes older than the age are pruned through the service', () => {
  const { service, clock } = seeded();
  service.setSliceState(worker, 'alpha', 's1', { state: 'ready' }, { writeId: 'w-old' });
  clock.now += 31 * 24 * 60 * 60_000;
  assert.equal(service.pruneWriteResults(30 * 24 * 60 * 60_000), 1);
});

// --- ids and keys --------------------------------------------------------------

test('ids are prefixed; a deleted project answers PROJECT_DELETED, also once a new one took its key', () => {
  const { service } = seeded();
  const old = service.readProject('alpha').project;
  assert.match(old.id, /^prj_/);
  service.deleteProject(owner, 'alpha', { confirm: true });
  assert.throws(() => service.readProject(old.id), code(E.deleted));
  assert.throws(() => service.readProject('alpha'), code(E.deleted));
  assert.throws(() => service.setSliceState(worker, old.id, 's1', { state: 'ready' }, { writeId: 'late' }), code(E.deleted));
  const fresh = service.createProject(owner, { key: 'alpha', name: 'Alpha again' });
  assert.notEqual(fresh.projectId, old.id);
  assert.throws(() => service.readProject(old.id), code(E.deleted));
  assert.equal(service.readProject('ALPHA').project.id, fresh.projectId);
});

test('keys: a slice key that looks like an id is refused; clashes ignore case', () => {
  const { service } = seeded();
  for (const key of ['slc_x', 'SLC_x', 'prj_x', 'mst_1']) {
    assert.throws(() => service.addSlice(owner, 'alpha', { milestone: 'm1', key, title: 'x' }), code(E.invalid), key);
  }
  assert.throws(() => service.createProject(owner, { key: 'prj_beta', name: 'B' }), code(E.invalid));
  assert.throws(() => service.createProject(owner, { key: 'Alpha', name: 'B' }), code(E.keyTaken));
  assert.throws(() => service.addSlice(owner, 'alpha', { milestone: 'm1', key: 'S1', title: 'x' }), code(E.keyTaken));
  assert.throws(() => service.addMilestone(owner, 'alpha', { key: 'M1', title: 'x' }), code(E.keyTaken));
  assert.equal(service.createProject(owner, { key: 'Beta-2', name: 'B' }).key, 'beta-2');
  const slice = service.readProject('alpha').milestones[0].slices[0];
  assert.equal(service.setSliceState(owner, 'alpha', slice.id, { state: 'ready' }).state, 'ready', 'an id works where a key does');
});

test('a moved project answers PROJECT_MOVED with its new home', () => {
  const { service, db } = setup();
  db.prepare(`INSERT INTO project_redirects (id, key, home_relay_id, moved_at) VALUES ('prj_gone', 'gone', ?, 'now')`).run(OTHER_RELAY);
  for (const ref of ['prj_gone', 'gone']) {
    assert.throws(() => service.readProject(ref), (error) => error.code === E.moved && error.details.homeRelayId === OTHER_RELAY);
  }
  assert.throws(() => service.readProject('nothing'), code(E.notFound));
});

// --- rights and actors -----------------------------------------------------

test('the person\'s operations refuse every other caller', () => {
  const callers = [agent('conv-a', ['projects', 'slices', 'milestones']), peer('conv-b', ['projects', 'slices', 'milestones']), cli];
  const operations = {
    pause: (s, a) => s.updateProject(a, 'alpha', { state: 'paused', pauseNote: 'holiday' }),
    rules: (s, a) => s.updateProject(a, 'alpha', { rules: 'be kind' }),
    repo: (s, a) => s.updateProject(a, 'alpha', { repo: { url: 'https://example.com/demo.git', branch: 'main' } }),
    archive: (s, a) => s.updateProject(a, 'alpha', { archived: true }),
    delete: (s, a) => s.deleteProject(a, 'alpha', { confirm: true }),
    reopenVerified: (s, a) => s.setSliceState(a, 'alpha', 's1', { state: 'in_progress', note: 'again' }),
    reopenMilestone: (s, a) => s.reopenMilestone(a, 'alpha', 'm1'),
    ownerVerifiesFlag: (s, a) => s.editSlice(a, 'alpha', 's1', { ownerVerifies: true }),
    removeLink: (s, a) => s.removeLink(a, 'alpha', 1),
    attachGroup: (s, a) => s.attachGroup(a, 'alpha', { groupId: 'grp_demo' }),
  };
  for (const [name, run] of Object.entries(operations)) {
    for (const caller of callers) {
      const { service } = seeded();
      verifiedBy(service, 's1');
      service.closeMilestone(owner, 'alpha', 'm1');
      service.addLink(owner, 'alpha', { kind: 'url', ref: 'https://example.com/spec' });
      assert.throws(() => run(service, caller), (error) => [E.ownerOnly, E.readOnlyCaller].includes(error.code), `${name} by ${caller.kind}`);
    }
    const { service } = seeded();
    verifiedBy(service, 's1');
    service.closeMilestone(owner, 'alpha', 'm1');
    service.addLink(owner, 'alpha', { kind: 'url', ref: 'https://example.com/spec' });
    assert.doesNotThrow(() => run(service, owner), `${name} by the person`);
  }
});

test('rights: create needs projects, structure needs slices, close needs milestones', () => {
  const { service } = seeded();
  assert.throws(() => service.createProject(agent('conv-a'), { key: 'beta', name: 'B' }), (error) => error.code === E.rightRequired && error.details.right === 'projects');
  assert.equal(service.createProject(agent('conv-a', ['projects']), { key: 'beta', name: 'B' }).state, 'active');
  assert.throws(() => service.createProject(agent('conv-a', ['projects']), { key: 'gamma', name: 'G', repo: { url: 'https://example.com/x', branch: 'main' } }), code(E.ownerOnly));
  for (const run of [
    (a) => service.updateProject(a, 'alpha', { name: 'New name' }),
    (a) => service.addMilestone(a, 'alpha', { key: 'm2', title: 'Second' }),
    (a) => service.addSlice(a, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' }),
    (a) => service.editSlice(a, 'alpha', 's1', { notes: 'details' }),
    (a) => service.reorderSlices(a, 'alpha', 'm1', ['s2', 's1']),
  ]) {
    assert.throws(() => run(agent('conv-a')), (error) => error.code === E.rightRequired && error.details.right === 'slices');
    assert.doesNotThrow(() => run(agent('conv-a', ['slices'])));
  }
  verifiedBy(service, 's1');
  service.setSliceState(owner, 'alpha', 's2', { state: 'dropped', note: 'not needed' });
  assert.throws(() => service.closeMilestone(agent('conv-a', ['slices']), 'alpha', 'm1'), (error) => error.code === E.rightRequired && error.details.right === 'milestones');
  assert.equal(service.closeMilestone(agent('conv-a', ['milestones']), 'alpha', 'm1').state, 'closed');
});

test('owner verifies: an agent\'s verify waits on the owner and it cannot clear the flag; the person verifies', () => {
  const { service, db } = seeded();
  service.editSlice(owner, 'alpha', 's1', { ownerVerifies: true });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented' });
  const asked = service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ok' });
  assert.equal(asked.status, 'awaiting_owner');
  assert.equal(sliceRow(db, 's1').state, 'implemented');
  assert.throws(() => service.editSlice(agent('conv-check', ['slices']), 'alpha', 's1', { ownerVerifies: false }), code(E.ownerOnly));
  assert.equal(service.setSliceState(owner, 'alpha', 's1', { state: 'verified', checkNote: 'seen' }).state, 'verified');
});

test('every lineage that implemented since the last ready is refused as verifier; a third session verifies', () => {
  const { service } = seeded();
  service.setSliceState(agent('conv-1'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-1'), 'alpha', 's1', { state: 'implemented' });
  service.setSliceState(agent('conv-3'), 'alpha', 's1', { state: 'in_progress', note: 'the check failed' });
  service.setSliceState(agent('conv-2'), 'alpha', 's1', { state: 'implemented' });
  for (const id of ['conv-1', 'conv-2']) {
    assert.throws(() => service.setSliceState(agent(id), 'alpha', 's1', { state: 'verified', checkNote: 'fine' }), code(E.sameSession), id);
  }
  assert.throws(() => service.setSliceState(agent('conv-3'), 'alpha', 's1', { state: 'verified' }), code(E.noteRequired));
  const answer = service.setSliceState(agent('conv-3'), 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests' });
  assert.equal(answer.state, 'verified');
  const slice = service.readProject('alpha').milestones[0].slices[0];
  assert.equal(slice.verified.note, 'ran the tests');
  assert.equal(slice.verified.by.conversationId, 'conv-3');
});

test('after an owner reopen to implemented, the implementing session still cannot verify its own work', () => {
  const { service } = seeded();
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented' });
  service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests' });
  service.setSliceState(owner, 'alpha', 's1', { state: 'implemented', note: 'look again' });
  assert.throws(() => service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'verified', checkNote: 'mine, fine' }), code(E.sameSession));
  assert.equal(service.readProject('alpha').milestones[0].slices[0].state, 'implemented');
  assert.equal(service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'again' }).state, 'verified');
});

test('implemented_json alone refuses its session as verifier', () => {
  const { service, db } = seeded();
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented' });
  db.prepare(`UPDATE project_slices SET implementers_json = '[]'`).run();
  assert.throws(() => service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'verified', checkNote: 'fine' }), code(E.sameSession));
});

test('the same conversation id on another relay is another session', () => {
  const { service } = seeded();
  service.setSliceState(agent('conv-1'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-1'), 'alpha', 's1', { state: 'implemented' });
  assert.equal(service.setSliceState(peer('conv-1'), 'alpha', 's1', { state: 'verified', checkNote: 'ok' }).state, 'verified');
});

test('an owner reopen moves verified_json into history and clears it', () => {
  const { service } = seeded();
  verifiedBy(service, 's1');
  service.setSliceState(owner, 'alpha', 's1', { state: 'implemented', note: 'wrong branch' });
  const slice = service.readProject('alpha').milestones[0].slices[0];
  assert.equal(slice.verified, null);
  assert.deepEqual(slice.implementers, [{ relayId: SELF, conversationId: 'conv-impl' }], 'the work on record keeps its implementer');
  const last = service.readHistory('alpha').entries.at(-1);
  assert.equal(last.before.verified.note, 'checked');
  assert.equal(last.after.verified, null);
  assert.equal(last.after.note, 'wrong branch');
});

test('cli and agents without a session read but do not write', () => {
  const { service } = seeded();
  assert.ok(service.readProject('alpha'));
  assert.throws(() => service.addLink(cli, 'alpha', { kind: 'url', ref: 'https://example.com' }), code(E.readOnlyCaller));
  assert.throws(() => service.setSliceState({ kind: 'agent', relayId: SELF, rights: ['slices'] }, 'alpha', 's1', { state: 'ready' }), code(E.readOnlyCaller));
  assert.throws(() => service.setSliceState({ kind: 'peer', conversationId: 'conv-x' }, 'alpha', 's1', { state: 'ready' }), code(E.invalid), 'a peer names its relay');
});

test('actorKindOf: only the owner and a browser of this relay are a person', () => {
  const req = (principal) => tagPrincipal({}, principal);
  assert.equal(actorKindOf(req({ kind: 'owner' })), 'person');
  assert.equal(actorKindOf(req({ kind: 'browser', sessionId: 'bs_1' })), 'person');
  assert.equal(actorKindOf(req({ kind: 'agent', agentKind: 's', conversationId: 'conv-a' })), 'agent');
  assert.equal(actorKindOf(req({ kind: 'agent', agentKind: 'c' })), 'cli');
  assert.equal(actorKindOf(req({ kind: 'peer', entryId: 'e1', relayId: OTHER_RELAY, epoch: 1 })), 'peer');
  assert.equal(actorKindOf(req({ kind: 'internal' })), null);
  assert.equal(actorKindOf(req({ kind: 'owner' }), { remote: true }), null);
  assert.equal(actorKindOf({}), null);
  assert.equal(actorKindOf(Object.create(req({ kind: 'browser', sessionId: 'bs_2' }))), 'person');
});

// --- progress ----------------------------------------------------------------

test('progress: verified ÷ (all − dropped); an all-dropped milestone has no slices', () => {
  const { service } = seeded();
  service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Second' });
  for (const key of ['s2', 's3', 's4', 's5']) service.addSlice(owner, 'alpha', { milestone: 'm1', key, title: key });
  for (const key of ['s1', 's2', 's3']) verifiedBy(service, key);
  service.setSliceState(owner, 'alpha', 's4', { state: 'dropped', note: 'not needed' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's5', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's5', { state: 'implemented' });
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 's6', title: 'six' });
  service.setSliceState(owner, 'alpha', 's6', { state: 'dropped', note: 'gone' });
  const read = service.readProject('alpha');
  assert.deepEqual([read.milestones[0].progress.verified, read.milestones[0].progress.total], [3, 4]);
  assert.equal(read.milestones[0].progress.label, '3 of 4 verified');
  assert.equal(read.milestones[1].progress.label, 'no slices');
  assert.equal(read.progress.label, '3 of 4 verified');
  assert.equal(read.currentMilestone.key, 'm1');
});

test('progress counts a pending check (flagged), not a failed one; none slices give "no slices"', () => {
  const base = { state: 'verified' };
  const result = progressOf([{ ...base, commit_check: 'ok' }, { ...base, commit_check: 'pending' }, { ...base, commit_check: 'not_on_target' }, { ...base, commit_check: 'none' }, { state: 'implemented' }]);
  assert.deepEqual({ verified: result.verified, total: result.total, pendingChecks: result.pendingChecks }, { verified: 3, total: 5, pendingChecks: 1 });
  assert.equal(progressOf([]).label, 'no slices');
});

test('a draft counts nowhere and gives no next slice; the current milestone is the first open one, never auto-done', () => {
  const { service } = seeded();
  service.createProject(owner, { key: 'draft', name: 'Draft', state: 'draft' });
  service.addMilestone(owner, 'draft', { key: 'm1', title: 'x' });
  service.addSlice(owner, 'draft', { milestone: 'm1', key: 's1', title: 'x', state: 'ready' });
  verifiedBy(service, 's1');
  const list = service.listProjects();
  assert.equal(list.projects.find((p) => p.key === 'draft').progress, null);
  assert.deepEqual(list.totals, { verified: 1, total: 1 });
  assert.equal(service.nextSlice('draft').slice, null);
  service.closeMilestone(owner, 'alpha', 'm1');
  const read = service.readProject('alpha');
  assert.equal(read.currentMilestone, null);
  assert.equal(read.project.state, 'active');
});

// --- milestones ------------------------------------------------------------

test('closing is refused naming the open slice; an owner reopen of a slice reopens the milestone with two rows', () => {
  const { service, db } = seeded();
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  verifiedBy(service, 's1');
  service.setSliceState(agent('conv-impl'), 'alpha', 's2', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's2', { state: 'implemented' });
  assert.throws(() => service.closeMilestone(worker, 'alpha', 'm1'), (error) => {
    assert.equal(error.code, E.milestoneNotDone);
    assert.match(error.message, /s2 \(implemented\)/);
    assert.deepEqual(error.details.open.map((s) => s.key), ['s2']);
    return true;
  });
  service.setSliceState(owner, 'alpha', 's2', { state: 'verified', checkNote: 'ok' });
  assert.equal(service.closeMilestone(worker, 'alpha', 'm1').state, 'closed');
  assert.throws(() => service.addSlice(worker, 'alpha', { milestone: 'm1', key: 's3', title: 'x' }), code(E.milestoneClosed));
  const rows = historyCount(db);
  const answer = service.setSliceState(owner, 'alpha', 's2', { state: 'in_progress', note: 'regressed' }, { writeId: 'w-reopen' });
  assert.equal(answer.milestoneReopened, true);
  assert.equal(historyCount(db), rows + 2);
  const [sliceRowH, milestoneRowH] = service.readHistory('alpha').entries.slice(-2);
  assert.deepEqual([sliceRowH.action, milestoneRowH.action], ['slice.state', 'milestone.reopen']);
  assert.deepEqual([sliceRowH.writeId, milestoneRowH.writeId], ['w-reopen', null]);
  assert.equal(service.readProject('alpha').milestones[0].state, 'open');
});

test('an agent cannot reopen a closed milestone through a slice; empty milestones close only by the person', () => {
  const { service } = seeded();
  service.setSliceState(owner, 'alpha', 's1', { state: 'dropped', note: 'out' });
  service.closeMilestone(worker, 'alpha', 'm1');
  assert.throws(() => service.setSliceState(worker, 'alpha', 's1', { state: 'planned' }), code(E.milestoneClosed));
  service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Empty' });
  assert.throws(() => service.closeMilestone(worker, 'alpha', 'm2'), code(E.ownerOnly));
  assert.equal(service.closeMilestone(owner, 'alpha', 'm2').state, 'closed');
  assert.throws(() => service.moveSlice(worker, 'alpha', 's1', { milestone: 'm2' }), code(E.milestoneClosed));
});

test('a verification waiting on the owner blocks the close; pending checks are listed', () => {
  const { service, db } = seeded();
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  verifiedBy(service, 's1');
  verifiedBy(service, 's2');
  db.prepare(`UPDATE project_slices SET commit_check = 'pending' WHERE key = 's2'`).run();
  const s1 = sliceRow(db, 's1');
  db.prepare(`INSERT INTO project_verifications (id, project_id, slice_id, slice_version, evidence_json, requested_by_json, state, created_at)
    VALUES ('ver_1', ?, ?, 1, '{}', '{}', 'pending', 'now')`).run(s1.project_id, s1.id);
  assert.throws(() => service.closeMilestone(worker, 'alpha', 'm1'), code(E.milestoneNotDone));
  db.prepare(`UPDATE project_verifications SET state = 'withdrawn'`).run();
  const closed = service.closeMilestone(worker, 'alpha', 'm1');
  assert.deepEqual(closed.pendingChecks.map((s) => s.key), ['s2']);
});

test('any slice transition withdraws a pending verification of it', () => {
  const { service, db } = seeded();
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented' });
  const s1 = sliceRow(db, 's1');
  db.prepare(`INSERT INTO project_verifications (id, project_id, slice_id, slice_version, evidence_json, requested_by_json, state, created_at)
    VALUES ('ver_1', ?, ?, ?, '{}', '{}', 'pending', 'now')`).run(s1.project_id, s1.id, s1.version);
  service.setSliceState(owner, 'alpha', 's1', { state: 'dropped', note: 'not needed' });
  assert.equal(db.prepare(`SELECT state FROM project_verifications`).get().state, 'withdrawn');
});

// --- positions -----------------------------------------------------------------

test('two reorders from one version: the second gets 409 with the current order', () => {
  const { service } = seeded();
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's3', title: 'Three' });
  const version = service.readProject('alpha').milestones[0].version;
  service.reorderSlices(worker, 'alpha', 'm1', ['s3', 's1', 's2'], { version });
  assert.throws(() => service.reorderSlices(worker, 'alpha', 'm1', ['s2', 's1', 's3'], { version }), (error) => {
    assert.equal(error.code, E.conflict);
    assert.equal(error.details.order.length, 3);
    return true;
  });
  assert.throws(() => service.reorderSlices(worker, 'alpha', 'm1', ['s1', 's2']), code(E.conflict), 'a list missing a slice');
  assert.deepEqual(service.readProject('alpha').milestones[0].slices.map((s) => s.key), ['s3', 's1', 's2']);
});

test('after any run of writes, positions are exactly 1..n in every milestone', () => {
  const { service, db } = seeded();
  service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Two' });
  service.addMilestone(owner, 'alpha', { key: 'm0', title: 'Zero', after: null });
  let seed = 7;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const keys = ['s1'];
  for (let step = 0; step < 120; step += 1) {
    const milestones = ['m0', 'm1', 'm2'];
    const pick = random(4);
    if (pick === 0 || keys.length < 3) {
      const key = `k${step}`;
      const after = random(2) && keys.length ? keys[random(keys.length)] : null;
      const milestone = milestones[random(3)];
      const inThat = service.readProject('alpha').milestones.find((m) => m.key === milestone).slices.map((s) => s.key);
      service.addSlice(worker, 'alpha', { milestone, key, title: key, after: after && inThat.includes(after) ? after : null });
      keys.push(key);
    } else if (pick === 1) {
      // Across milestones or within one; with after (another slice of the
      // target) or to the end. Within one and without after, nothing moves.
      const key = keys[random(keys.length)];
      const milestone = milestones[random(3)];
      const others = service.readProject('alpha').milestones.find((m) => m.key === milestone).slices.map((s) => s.key).filter((k) => k !== key);
      const after = random(2) && others.length ? others[random(others.length)] : null;
      service.moveSlice(worker, 'alpha', key, { milestone, after });
    } else if (pick === 2) {
      const m = service.readProject('alpha').milestones[random(3)];
      const order = m.slices.map((s) => s.key).reverse();
      service.reorderSlices(worker, 'alpha', m.key, order, { version: m.version });
    } else {
      service.reorderMilestones(worker, 'alpha', [...milestones].sort(() => random(3) - 1));
    }
  }
  for (const m of db.prepare(`SELECT id FROM project_milestones`).all()) {
    const positions = db.prepare(`SELECT position FROM project_slices WHERE milestone_id = ? ORDER BY position`).all(m.id).map((r) => r.position);
    assert.deepEqual(positions, positions.map((_, i) => i + 1));
  }
  const milestonePositions = db.prepare(`SELECT position FROM project_milestones ORDER BY position`).all().map((r) => r.position);
  assert.deepEqual(milestonePositions, [1, 2, 3]);
});

test('insert after a slice, and a move to another milestone renumbers both', () => {
  const { service } = seeded();
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's3', title: 'Three', after: 's1' });
  assert.deepEqual(service.readProject('alpha').milestones[0].slices.map((s) => [s.key, s.position]), [['s1', 1], ['s3', 2], ['s2', 3]]);
  service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Second' });
  service.moveSlice(worker, 'alpha', 's3', { milestone: 'm2' });
  const [m1, m2] = service.readProject('alpha').milestones;
  assert.deepEqual(m1.slices.map((s) => [s.key, s.position]), [['s1', 1], ['s2', 2]]);
  assert.deepEqual(m2.slices.map((s) => [s.key, s.position]), [['s3', 1]]);
});

// --- history --------------------------------------------------------------------

test('history orders by seq even when the clock goes backwards, and pages by seq', () => {
  const { service, clock } = seeded();
  for (let i = 0; i < 25; i += 1) {
    clock.now += (i % 2 ? -3 : 1) * 60_000;
    service.editSlice(worker, 'alpha', 's1', { title: `title ${i}` });
  }
  const read = service.readProject('alpha');
  assert.equal(read.history.length, 20);
  const seqs = read.history.map((h) => h.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.ok(read.history.some((h, i) => i > 0 && h.at < read.history[i - 1].at), 'the clock went backwards');
  const page = service.readHistory('alpha', { beforeSeq: read.historyBefore, limit: 50 });
  assert.equal(page.entries.length, 3 + 25 - 20);
  assert.ok(page.entries.every((h) => h.seq < read.historyBefore));
  const since = service.readHistory('alpha', { afterSeq: seqs.at(-2) });
  assert.deepEqual(since.entries.map((h) => h.seq), [seqs.at(-1)]);
});

test('history keeps the changed fields only, texts clipped', () => {
  const { service } = seeded();
  service.editSlice(worker, 'alpha', 's1', { title: 'Renamed', notes: 'x'.repeat(5_000) });
  const last = service.readHistory('alpha').entries.at(-1);
  assert.deepEqual(Object.keys(last.after).sort(), ['notes', 'title']);
  assert.equal(last.after.notes.length, HISTORY_TEXT_CLIP + 1);
  assert.equal(last.before.title, 'One');
  assert.equal(service.readProject('alpha').milestones[0].slices[0].notes.length, 5_000, 'the slice keeps the whole text');
});

test('delete removes every row of the project and leaves only the tombstone', () => {
  const { service, db } = seeded();
  verifiedBy(service, 's1');
  service.addLink(worker, 'alpha', { kind: 'session', ref: 'conv-worker', slice: 's1' });
  service.attachGroup(owner, 'alpha', { groupId: 'grp_demo' });
  service.setSliceState(worker, 'alpha', 's1', { state: 'verified' }, { writeId: 'w-x' });
  const id = service.readProject('alpha').project.id;
  assert.throws(() => service.deleteProject(owner, 'alpha'), code(E.invalid), 'needs confirm');
  service.deleteProject(owner, 'alpha', { confirm: true });
  for (const table of PROJECT_TABLES.filter((t) => !['projects', 'project_tombstones', 'project_redirects'].includes(t))) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get(id).n, 0, table);
  }
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM projects`).get().n, 0);
  assert.deepEqual(db.prepare(`SELECT id, key FROM project_tombstones`).all(), [{ id, key: 'alpha' }]);
});

test('archive: hidden from lists, read-only, nothing deleted; the person unarchives', () => {
  const { service } = seeded();
  service.updateProject(owner, 'alpha', { archived: true });
  assert.equal(service.listProjects().projects.length, 0);
  assert.equal(service.listProjects({ includeArchived: true }).projects[0].archived, true);
  assert.equal(service.readProject('alpha').milestones[0].slices.length, 1);
  assert.throws(() => service.setSliceState(owner, 'alpha', 's1', { state: 'ready' }), code(E.archived));
  assert.throws(() => service.updateProject(owner, 'alpha', { archived: false, name: 'x' }), code(E.archived));
  service.updateProject(owner, 'alpha', { archived: false });
  assert.equal(service.setSliceState(owner, 'alpha', 's1', { state: 'ready' }).state, 'ready');
});

// --- limits, repo, links, dependencies --------------------------------------

test('fields over their limit are refused', () => {
  const { service } = seeded();
  assert.throws(() => service.createProject(owner, { key: 'long', name: 'n'.repeat(121) }), code(E.tooLong));
  assert.throws(() => service.updateProject(worker, 'alpha', { goal: 'g'.repeat(2_001) }), code(E.tooLong));
  assert.throws(() => service.addSlice(worker, 'alpha', { milestone: 'm1', key: 's9', title: 't'.repeat(201) }), code(E.tooLong));
  assert.throws(() => service.editSlice(worker, 'alpha', 's1', { notes: 'n'.repeat(20_001) }), code(E.tooLong));
  assert.throws(() => service.updateProject(owner, 'alpha', { rules: 'r'.repeat(20_001) }), code(E.tooLong));
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented' });
  assert.throws(() => service.setSliceState(worker, 'alpha', 's1', { state: 'verified', checkNote: 'c'.repeat(4_001) }), code(E.tooLong));
});

test('the repo URL is stored without credentials; branch names are checked', () => {
  const { service } = setup();
  service.createProject(owner, { key: 'repo', name: 'Repo', repo: { url: 'https://user:token@example.com/demo/app.git', branch: 'main' } });
  assert.deepEqual(service.readProject('repo').project.repo, { url: 'https://example.com/demo/app.git', branch: 'main' });
  assert.equal(stripRepoUrl('ssh://git@example.com:22/demo/app.git'), 'ssh://example.com:22/demo/app.git');
  assert.equal(stripRepoUrl('git@example.com:demo/app.git'), 'git@example.com:demo/app.git');
  assert.throws(() => stripRepoUrl('ext::sh -c touch'), code(E.invalid));
  for (const bad of ['-x', '--output=x', 'a..b', 'a@{1}', 'a b', 'x.lock', '/x', 'x/', '.hidden', 'a//b', '']) {
    assert.equal(isValidBranchName(bad), false, bad);
  }
  for (const good of ['main', 'feat/a-b', 'release/1.2', 'v1']) assert.equal(isValidBranchName(good), true, good);
  assert.throws(() => service.updateProject(owner, 'repo', { repo: { url: 'https://example.com/x', branch: '-x' } }), code(E.invalid));
});

test('a repo project needs a commit or branch at implemented and a commit at verified, both checked', () => {
  const { service } = seeded({ repo: { url: 'https://example.com/demo.git', branch: 'main' } });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  assert.throws(() => service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented' }), code(E.evidenceRequired));
  assert.throws(() => service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', branch: '-x' }), code(E.invalid));
  assert.throws(() => service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: 'abc1234' }), code(E.invalid));
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', branch: 'feat/one' });
  assert.throws(() => service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ok' }), code(E.evidenceRequired));
  const commitCheck = { result: 'ok', ref: 'refs/remotes/origin/main', commit: COMMIT, checkedAt: '2026-12-01T10:00:00.000Z', relayId: SELF };
  assert.equal(service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ok', commit: COMMIT }, { commitCheck }).state, 'verified');
});

test('a short hash is refused, naming git rev-parse; so is a full-length id padded with zeros, at implemented and at verified', () => {
  const { service, db } = seeded({ repo: { url: 'https://example.com/demo.git', branch: 'main' } });
  const refused = (pattern) => (error) => code(E.invalid)(error) && pattern.test(error.message) && error.details?.field === 'commit';
  const shortText = /^pass the full commit id \(40 or 64 hex characters\), not a short hash: git rev-parse <hex> prints it$/;
  const paddedText = /^looks padded with zeros: pass the real full id \(git rev-parse <hex>\)$/;
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  assert.throws(() => service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: 'bbbf8c85' }), refused(shortText));
  // A short hash padded to a full id's length: 40 or 64 hex, ending in 12 or more zeros.
  const padded = [`bbbf8c85${'0'.repeat(32)}`, `${'c'.repeat(28)}${'0'.repeat(12)}`, `ABC1234${'0'.repeat(57)}`];
  for (const commit of padded) {
    assert.throws(() => service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit }), refused(paddedText), commit);
  }
  assert.equal(sliceRow(db, 's1').state, 'in_progress');
  // A real full id may end in a few zeros: 11 here, and 3 below.
  const implemented = `${'c'.repeat(29)}${'0'.repeat(11)}`;
  assert.equal(service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: implemented }).state, 'implemented');
  const checked = (commit) => ({ commitCheck: { result: 'ok', ref: 'refs/remotes/origin/main', commit, checkedAt: '2026-12-01T10:00:00.000Z', relayId: SELF } });
  for (const commit of padded) {
    const lower = commit.toLowerCase();
    assert.throws(() => service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ok', commit }, checked(lower)), refused(paddedText), commit);
  }
  assert.equal(sliceRow(db, 's1').state, 'implemented');
  const real = `${'d'.repeat(37)}000`;
  assert.equal(service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ok', commit: real }, checked(real)).state, 'verified');
});

test('agents append links; only the person removes them', () => {
  const { service } = seeded();
  const { linkId } = service.addLink(agent('conv-a'), 'alpha', { kind: 'session', ref: 'conv-a', slice: 's1' });
  const link = service.readProject('alpha').links[0];
  assert.equal(link.relayId, SELF, 'a session link names its relay');
  assert.throws(() => service.removeLink(agent('conv-a', ['slices']), 'alpha', linkId), code(E.ownerOnly));
  service.removeLink(owner, 'alpha', linkId);
  assert.equal(service.readProject('alpha').links.length, 0);
  assert.throws(() => service.addLink(agent('conv-a'), 'alpha', { kind: 'other', ref: 'x' }), code(E.invalid));
});

test('a url link is an http or https address, the scheme in any case; other kinds keep their shape', () => {
  const { service } = seeded();
  for (const ref of ['https://example.com/notes', 'http://example.com', 'HTTPS://Example.com/a']) {
    assert.doesNotThrow(() => service.addLink(agent('conv-a'), 'alpha', { kind: 'url', ref }), ref);
  }
  const before = service.readProject('alpha').links.length;
  for (const ref of ['javascript:alert(1)', 'JavaScript:void(0)', 'data:text/html,hi', 'file:///home/dev/notes.txt', 'ftp://example.com', 'example.com/notes', '//example.com']) {
    for (const caller of [agent('conv-a'), owner]) {
      assert.throws(() => service.addLink(caller, 'alpha', { kind: 'url', ref }), code(E.invalid), ref);
    }
  }
  assert.equal(service.readProject('alpha').links.length, before, 'nothing was added');
  assert.doesNotThrow(() => service.addLink(agent('conv-a'), 'alpha', { kind: 'file', ref: 'docs/notes.md' }));
});

test('dependencies: no self, no cycle; a dropped dependency does not block', () => {
  const { service } = seeded();
  service.addSlice(worker, 'alpha', { milestone: 'm1', key: 's2', title: 'Two', dependsOn: ['s1'] });
  assert.throws(() => service.editSlice(worker, 'alpha', 's1', { dependsOn: ['s2'] }), code(E.dependency));
  assert.throws(() => service.editSlice(worker, 'alpha', 's1', { dependsOn: ['s1'] }), code(E.dependency));
  service.addSlice(worker, 'alpha', { milestone: 'm1', key: 's3', title: 'Three', dependsOn: ['s2'] });
  assert.throws(() => service.editSlice(worker, 'alpha', 's1', { dependsOn: ['s3'] }), code(E.dependency), 'a longer cycle');
  service.setSliceState(owner, 'alpha', 's1', { state: 'dropped', note: 'not needed' });
  service.setSliceState(worker, 'alpha', 's2', { state: 'ready' });
  const next = service.nextSlice('alpha');
  assert.equal(next.slice.key, 's2');
  assert.deepEqual(next.blocked, []);
});

test('next_slice: a dropped dependency is satisfied, a planned or in-progress one blocks, dropped and verified together offer the slice', () => {
  const dropped = seeded();
  dropped.service.addSlice(worker, 'alpha', { milestone: 'm1', key: 's2', title: 'Two', dependsOn: ['s1'] });
  dropped.service.setSliceState(owner, 'alpha', 's1', { state: 'dropped', note: 'not needed' });
  dropped.service.setSliceState(worker, 'alpha', 's2', { state: 'ready' });
  assert.equal(dropped.service.nextSlice('alpha').slice.key, 's2', 'a dropped dependency does not block');

  const open = seeded();
  open.service.addSlice(worker, 'alpha', { milestone: 'm1', key: 's2', title: 'Two', dependsOn: ['s1'] });
  open.service.setSliceState(worker, 'alpha', 's2', { state: 'ready' });
  let next = open.service.nextSlice('alpha');
  assert.equal(next.slice, null, 'a planned dependency blocks');
  assert.deepEqual(next.blocked[0].blockers.map((b) => [b.key, b.state, b.reason]), [['s1', 'planned', 'not_verified']]);
  open.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  next = open.service.nextSlice('alpha');
  assert.equal(next.slice, null, 'an in-progress dependency blocks');
  assert.deepEqual(next.blocked[0].blockers.map((b) => [b.key, b.state, b.reason]), [['s1', 'in_progress', 'not_verified']]);

  const mixed = seeded();
  mixed.service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  mixed.service.addSlice(worker, 'alpha', { milestone: 'm1', key: 's3', title: 'Three', dependsOn: ['s1', 's2'] });
  mixed.service.setSliceState(owner, 'alpha', 's1', { state: 'dropped', note: 'not needed' });
  verifiedBy(mixed.service, 's2');
  mixed.service.setSliceState(worker, 'alpha', 's3', { state: 'ready' });
  next = mixed.service.nextSlice('alpha');
  assert.equal(next.slice.key, 's3', 'one dropped and one verified dependency offer the slice');
  assert.deepEqual(next.blocked, []);
});

test('pause: the person pauses with a note; leaving pause clears it', () => {
  const { service } = seeded();
  service.updateProject(owner, 'alpha', { state: 'paused', pauseNote: 'until the review', pausedUntil: '2026-12-10T00:00:00Z' });
  let project = service.readProject('alpha').project;
  assert.deepEqual([project.state, project.pauseNote, project.pausedUntil], ['paused', 'until the review', '2026-12-10T00:00:00.000Z']);
  service.updateProject(owner, 'alpha', { state: 'active' });
  project = service.readProject('alpha').project;
  assert.deepEqual([project.state, project.pauseNote, project.pausedUntil], ['active', '', null]);
  assert.throws(() => service.updateProject(owner, 'alpha', { state: 'draft' }), code(E.invalid));
});

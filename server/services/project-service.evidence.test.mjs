import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService, readCommitCheck, readLineage } from './project-service.mjs';

const SELF = 'relay-a-instance';
const OTHER_RELAY = 'relay-b-instance';
const COMMIT = 'c'.repeat(40);
const REPO = { url: 'https://example.com/demo.git', branch: 'main' };
const AT = '2026-12-01T09:59:00.000Z';
const E = PROJECT_ERRORS;

const owner = { kind: 'person' };
const cli = { kind: 'cli', relayId: SELF };
const agent = (conversationId, lineage = [{ relayId: SELF, conversationId }], extra = {}) => ({
  kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights: [], lineage, ...extra,
});
const peer = (conversationId) => ({
  kind: 'peer', relayId: OTHER_RELAY, conversationId, relayName: 'relay B', rights: [], lineage: [{ relayId: OTHER_RELAY, conversationId }],
});
const check = (result, extra = {}) => ({ result, commit: COMMIT, checkedAt: AT, relayId: SELF, ref: 'refs/remotes/origin/main', ...extra });

function setup({ repo = REPO, ownerVerifies = false } = {}) {
  const db = new Database(':memory:');
  migrateProjects(db);
  let n = 0;
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => Date.parse('2026-12-01T10:00:00Z'),
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
  });
  service.createProject(owner, { key: 'alpha', name: 'Alpha', repo });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One', ownerVerifies });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  return { db, service };
}

function implementedBy(service, actor, key = 's1') {
  service.setSliceState(actor, 'alpha', key, { state: 'in_progress' });
  service.setSliceState(actor, 'alpha', key, { state: 'implemented', commit: COMMIT });
}

const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;
const sliceRow = (db, key = 's1') => db.prepare('SELECT * FROM project_slices WHERE key = ?').get(key);
const historyCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
const verifications = (db) => db.prepare('SELECT * FROM project_verifications ORDER BY created_at, id').all();
const verify = (service, actor, opts = {}, input = {}) =>
  service.setSliceState(actor, 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: COMMIT, ...input }, opts);

test('the commit check comes only as the separate parameter: a check-shaped input field is ignored', () => {
  const { db, service } = setup();
  implementedBy(service, agent('conv-impl'));
  for (const input of [{ commitCheck: check('ok') }, { check: check('ok') }, { commit_check: 'ok' }]) {
    assert.throws(() => verify(service, agent('conv-check'), {}, input), code(E.evidenceRequired));
  }
  assert.equal(sliceRow(db).state, 'implemented');
  assert.equal(verify(service, agent('conv-check'), { commitCheck: check('ok') }).state, 'verified');
});

test('a check that is not the verifying relay\'s, or not for this commit, or malformed, is refused', () => {
  const { db, service } = setup();
  implementedBy(service, agent('conv-impl'));
  const bad = [
    check('ok', { relayId: OTHER_RELAY }),
    check('ok', { relayId: undefined }),
    check('ok', { commit: 'd'.repeat(40) }),
    check('ok', { checkedAt: 'yesterday' }),
    check('ok', { checkedAt: undefined }),
    check('fine'),
    check('pending'),
    check('pending', { reason: 'because' }),
    check('ok', { ref: 42 }),
    'ok',
    [check('ok')],
  ];
  for (const commitCheck of bad) {
    assert.throws(() => verify(service, agent('conv-check'), { commitCheck }), code(E.evidenceRequired), JSON.stringify(commitCheck));
  }
  assert.equal(sliceRow(db).state, 'implemented');
  // A peer's check names the peer's relay.
  assert.throws(() => verify(service, peer('conv-p'), { commitCheck: check('ok') }), code(E.evidenceRequired));
  assert.equal(verify(service, peer('conv-p'), { commitCheck: check('ok', { relayId: OTHER_RELAY }) }).state, 'verified');
});

test('readCommitCheck keeps only the known fields and writes its own evidence', () => {
  const out = readCommitCheck({ ...check('pending', { reason: 'shallow' }), detail: 'fatal: /home/dev/x', evidence: 'peer text', limit: 'x', gitVersion: '2.50.0' },
    { relayId: SELF, commit: COMMIT });
  assert.deepEqual(Object.keys(out).sort(), ['checkedAt', 'commit', 'evidence', 'limit', 'reason', 'ref', 'relayId', 'result']);
  assert.match(out.evidence, /shallow/);
  assert.notEqual(out.limit, 'x');
  assert.equal(readCommitCheck(check('ok', { reason: 'shallow' }), { relayId: SELF, commit: COMMIT }).reason, undefined);
});

test('missing and not_on_target refuse the verify; the slice stays implemented at its version', () => {
  const { db, service } = setup();
  implementedBy(service, agent('conv-impl'));
  const before = sliceRow(db);
  const rows = historyCount(db);
  for (const result of ['missing', 'not_on_target']) {
    assert.throws(() => verify(service, agent('conv-check'), { commitCheck: check(result) }), (error) => {
      assert.equal(error.code, E.commitCheckFailed);
      assert.equal(error.status, 409);
      assert.equal(error.details.check.result, result);
      return true;
    });
  }
  const after = sliceRow(db);
  assert.equal(after.state, 'implemented');
  assert.equal(after.version, before.version);
  assert.equal(after.commit_check, before.commit_check);
  assert.equal(historyCount(db), rows);
});

test('ok and pending store verified with the check, its time and its evidence; no repo stores none', () => {
  const { db, service } = setup();
  implementedBy(service, agent('conv-impl'));
  verify(service, agent('conv-check'), { commitCheck: check('pending', { reason: 'ref_missing', checkedAt: '2026-12-01T09:00:00Z' }) });
  const row = sliceRow(db);
  assert.equal(row.state, 'verified');
  assert.equal(row.commit_check, 'pending');
  assert.equal(row.commit_checked_at, '2026-12-01T09:00:00Z');
  const stored = JSON.parse(row.verified_json);
  assert.equal(stored.check.result, 'pending');
  assert.equal(stored.check.reason, 'ref_missing');
  assert.match(stored.check.evidence, /not fetched the target branch/);
  assert.equal(typeof stored.check.limit, 'string');

  const ok = setup();
  implementedBy(ok.service, agent('conv-impl'));
  verify(ok.service, agent('conv-check'), { commitCheck: check('ok') });
  assert.equal(sliceRow(ok.db).commit_check, 'ok');
  assert.equal(sliceRow(ok.db).commit_checked_at, AT);

  const bare = setup({ repo: null });
  implementedBy(bare.service, agent('conv-impl'));
  bare.service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'looked' });
  assert.equal(sliceRow(bare.db).commit_check, 'none');
  assert.equal(sliceRow(bare.db).commit_checked_at, null);
});

test('lineage: an ancestor of the verifier that implemented is refused; a sibling and the parent are not', () => {
  const lines = {
    // S1 implemented. S1' is its compaction (same root), S2' a child of S1.
    s1Compacted: [{ relayId: SELF, conversationId: 'conv-s1' }, { relayId: SELF, conversationId: 'conv-parent' }],
    s2Compacted: [{ relayId: SELF, conversationId: 'conv-s2' }, { relayId: SELF, conversationId: 'conv-s1' }, { relayId: SELF, conversationId: 'conv-parent' }],
    crossRelay: [{ relayId: SELF, conversationId: 'conv-x' }, { relayId: OTHER_RELAY, conversationId: 'conv-far' }],
  };
  const { service } = setup({ repo: null });
  implementedBy(service, agent('conv-s1', lines.s1Compacted));
  assert.throws(() => service.setSliceState(agent('conv-s1', lines.s1Compacted), 'alpha', 's1', { state: 'verified', checkNote: 'x' }), code(E.sameSession));
  assert.throws(() => service.setSliceState(agent('conv-s2', lines.s2Compacted), 'alpha', 's1', { state: 'verified', checkNote: 'x' }), code(E.sameSession));
  const sibling = [{ relayId: SELF, conversationId: 'conv-sib' }, { relayId: SELF, conversationId: 'conv-parent' }];
  const parent = [{ relayId: SELF, conversationId: 'conv-parent' }];
  assert.equal(service.setSliceState(agent('conv-sib', sibling), 'alpha', 's1', { state: 'verified', checkNote: 'x' }).state, 'verified');
  // The parent, on the second slice.
  implementedBy(service, agent('conv-s1', lines.s1Compacted), 's2');
  assert.equal(service.setSliceState(agent('conv-parent', parent), 'alpha', 's2', { state: 'verified', checkNote: 'x' }).state, 'verified');

  // A cross-relay ancestor recorded in the lineage.
  const far = setup({ repo: null });
  implementedBy(far.service, peer('conv-far'));
  assert.throws(() => far.service.setSliceState(agent('conv-x', lines.crossRelay), 'alpha', 's1', { state: 'verified', checkNote: 'x' }), code(E.sameSession));
});

test('a lineage that is unknown, missing, too long or malformed is refused before anything else', () => {
  const { db, service } = setup();
  implementedBy(service, agent('conv-impl'));
  const tooLong = Array.from({ length: 9 }, (_, i) => ({ relayId: SELF, conversationId: `conv-${i}` }));
  const actors = [
    agent('conv-check', [{ relayId: SELF, conversationId: 'conv-check' }], { lineageUnknown: true }),
    agent('conv-check', undefined, { lineage: undefined }),
    agent('conv-check', tooLong),
    agent('conv-check', [{ relayId: SELF }]),
    agent('conv-check', 'conv-check'),
  ];
  for (const actor of actors) {
    // Unknown comes first: no note, no commit, no check is asked for.
    assert.throws(() => service.setSliceState(actor, 'alpha', 's1', { state: 'verified' }), (error) => {
      assert.equal(error.code, E.lineageUnknown);
      assert.equal(error.status, 403);
      return true;
    });
  }
  assert.equal(sliceRow(db).state, 'implemented');
  assert.equal(readLineage(tooLong), null);
  assert.equal(readLineage(tooLong.slice(0, 8)).length, 8);
});

test('the evidence rules run in order: same session, then the note, the commit and the check', () => {
  const { service } = setup();
  implementedBy(service, agent('conv-impl'));
  assert.throws(() => service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'verified' }), code(E.sameSession));
  assert.throws(() => service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified' }), code(E.noteRequired));
  assert.throws(() => service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'x' }),
    (error) => error.code === E.evidenceRequired && error.details.fields[0] === 'commit');
  assert.throws(() => service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'x', commit: COMMIT }),
    (error) => error.code === E.evidenceRequired && error.details.fields[0] === 'commitCheck');
});

test('the earlier implementer of a slice that went back to in_progress still may not verify it', () => {
  const { service } = setup({ repo: null });
  implementedBy(service, agent('conv-s1'));
  service.setSliceState(agent('conv-s3'), 'alpha', 's1', { state: 'in_progress', note: 'the check failed' });
  service.setSliceState(agent('conv-s2'), 'alpha', 's1', { state: 'implemented' });
  assert.throws(() => service.setSliceState(agent('conv-s1'), 'alpha', 's1', { state: 'verified', checkNote: 'x' }), code(E.sameSession));
  assert.equal(service.setSliceState(agent('conv-s3'), 'alpha', 's1', { state: 'verified', checkNote: 'x' }).state, 'verified');
});

test('owner verifies: an agent\'s verify waits on the owner; only the person\'s decision verifies', () => {
  const { db, service } = setup({ ownerVerifies: true });
  implementedBy(service, agent('conv-impl'));
  const before = sliceRow(db);
  const projectBefore = service.readProject('alpha').project.version;
  const rows = historyCount(db);
  const asked = verify(service, agent('conv-check'), { commitCheck: check('ok') });
  assert.equal(asked.status, 'awaiting_owner');
  assert.match(asked.verificationId, /^vrf_/);
  assert.equal(sliceRow(db).state, 'implemented');
  assert.equal(sliceRow(db).version, before.version);
  assert.equal(service.readProject('alpha').project.version, projectBefore);
  assert.equal(historyCount(db), rows + 1);
  const last = db.prepare('SELECT * FROM project_history ORDER BY seq DESC').get();
  assert.equal(last.action, 'slice.verify_request');
  assert.equal(JSON.parse(last.after_json).verificationId, asked.verificationId);

  // Progress does not count it; the read shows it waiting.
  const read = service.readProject('alpha');
  assert.equal(read.progress.verified, 0);
  assert.equal(read.milestones[0].slices.find((s) => s.key === 's1').awaitingOwner, true);
  const pending = service.pendingVerifications('alpha');
  assert.equal(pending.verifications.length, 1);
  assert.deepEqual(
    { id: pending.verifications[0].verificationId, key: pending.verifications[0].sliceKey, title: pending.verifications[0].sliceTitle },
    { id: asked.verificationId, key: 's1', title: 'One' },
  );
  assert.equal(pending.verifications[0].evidence.check.result, 'ok');
  assert.equal(pending.verifications[0].requestedBy.conversationId, 'conv-check');

  // A second agent verify: 409.
  assert.throws(() => verify(service, agent('conv-other'), { commitCheck: check('ok') }), (error) => {
    assert.equal(error.code, E.awaitingOwner);
    assert.equal(error.status, 409);
    assert.equal(error.details.verificationId, asked.verificationId);
    return true;
  });
  // The evidence rules still apply to the request.
  assert.throws(() => verify(service, agent('conv-impl'), { commitCheck: check('ok') }), code(E.sameSession));

  // Peers, agents and the cli token do not decide.
  for (const actor of [agent('conv-other'), peer('conv-p'), cli]) {
    assert.throws(() => service.decideVerification(actor, 'alpha', asked.verificationId, { decision: 'verify' }), code(E.ownerOnly));
  }
  assert.equal(sliceRow(db).state, 'implemented');

  const decided = service.decideVerification(owner, 'alpha', asked.verificationId, { decision: 'verify', note: 'looked too' });
  assert.equal(decided.state, 'verified');
  assert.equal(decided.decision, 'verify');
  const row = sliceRow(db);
  assert.equal(row.state, 'verified');
  assert.equal(row.version, before.version + 1);
  assert.equal(row.commit_check, 'ok');
  assert.equal(row.commit_checked_at, AT);
  const stored = JSON.parse(row.verified_json);
  assert.equal(stored.by.kind, 'person');
  assert.equal(stored.proposedBy.conversationId, 'conv-check');
  assert.equal(stored.note, 'ran the tests');
  assert.equal(stored.check.result, 'ok');
  assert.equal(verifications(db)[0].state, 'verified');
  assert.deepEqual(service.pendingVerifications('alpha').verifications, []);

  // Deciding again changes nothing.
  const again = service.decideVerification(owner, 'alpha', asked.verificationId, { decision: 'reject', note: 'no' });
  assert.equal(again.alreadyDecided, true);
  assert.equal(sliceRow(db).version, row.version);
});

test('owner verifies: a reject needs a note and sends the slice back to in_progress', () => {
  const { db, service } = setup({ ownerVerifies: true });
  implementedBy(service, agent('conv-impl'));
  const { verificationId } = verify(service, agent('conv-check'), { commitCheck: check('ok') });
  assert.throws(() => service.decideVerification(owner, 'alpha', verificationId, { decision: 'reject' }), code(E.noteRequired));
  assert.throws(() => service.decideVerification(owner, 'alpha', verificationId, { decision: 'maybe' }), code(E.invalid));
  const answer = service.decideVerification(owner, 'alpha', verificationId, { decision: 'reject', note: 'the docs are missing' });
  assert.equal(answer.state, 'in_progress');
  const row = sliceRow(db);
  assert.equal(row.state, 'in_progress');
  assert.equal(JSON.parse(row.claimed_json).kind, 'person');
  assert.deepEqual(JSON.parse(row.implementers_json), [{ relayId: SELF, conversationId: 'conv-impl' }]);
  assert.equal(verifications(db)[0].state, 'rejected');
  const last = db.prepare('SELECT * FROM project_history ORDER BY seq DESC').get();
  assert.equal(JSON.parse(last.after_json).note, 'the docs are missing');
  assert.equal(JSON.parse(last.after_json).verificationId, verificationId);
});

test('owner verifies: notes, dependencies, a link, a reorder or a move while it waits do not stop the decision', () => {
  const { db, service } = setup({ ownerVerifies: true });
  service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Second' });
  implementedBy(service, agent('conv-impl'));
  const { verificationId } = verify(service, agent('conv-check'), { commitCheck: check('ok') });
  service.editSlice(owner, 'alpha', 's1', { notes: 'more detail' });
  service.editSlice(owner, 'alpha', 's1', { dependsOn: ['s2'] });
  service.addLink(owner, 'alpha', { kind: 'url', ref: 'https://example.com/notes', slice: 's1' });
  service.reorderSlices(owner, 'alpha', 'm1', ['s1', 's2']);
  const drawn = service.inboxVerifications()[0].sliceVersion;
  // Within its milestone a move keeps the slice's version; across one it moves it.
  service.moveSlice(owner, 'alpha', 's1', { milestone: 'm1', after: 's2' });
  assert.equal(service.inboxVerifications()[0].sliceVersion, drawn);
  service.moveSlice(owner, 'alpha', 's1', { milestone: 'm2' });
  // The project's other fields are not its target.
  service.updateProject(owner, 'alpha', { goal: 'a goal', rules: 'be kind', repo: { ...REPO } });
  assert.equal(verifications(db)[0].state, 'pending');
  assert.equal(service.pendingVerifications('alpha').verifications.length, 1);
  // A card drawn before the move is stale; the refreshed Inbox card answers.
  assert.throws(() => service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' }, { version: drawn }), (error) => error.code === PROJECT_ERRORS.conflict);
  const refreshed = service.inboxVerifications()[0].sliceVersion;
  assert.equal(refreshed, drawn + 1);
  assert.equal(service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' }, { version: refreshed }).state, 'verified');
  assert.equal(sliceRow(db).state, 'verified');
});

test('owner verifies: a change of the slice\'s title, spec or "owner verifies" withdraws the waiting verification', () => {
  const edits = {
    title: { title: 'One, redefined' },
    specRef: { specRef: 'docs/spec.md#one' },
    ownerVerifies: { ownerVerifies: false },
  };
  for (const [name, changes] of Object.entries(edits)) {
    const { db, service } = setup({ ownerVerifies: true });
    implementedBy(service, agent('conv-impl'));
    const { verificationId } = verify(service, agent('conv-check'), { commitCheck: check('ok') });
    const edited = service.editSlice(owner, 'alpha', 's1', changes);
    assert.equal(edited.verificationsWithdrawn, 1, name);
    assert.equal(verifications(db)[0].state, 'withdrawn', name);
    const last = db.prepare('SELECT * FROM project_history ORDER BY seq DESC').get();
    assert.equal(last.action, 'slice.update', name);
    assert.equal(JSON.parse(last.after_json).verificationsWithdrawn, 1, name);
    assert.deepEqual(service.pendingVerifications('alpha').verifications, [], name);

    const before = sliceRow(db);
    const rows = historyCount(db);
    const answer = service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' });
    assert.equal(answer.alreadyDecided, true, name);
    assert.equal(answer.verification, 'withdrawn', name);
    assert.deepEqual(sliceRow(db), before, name);
    assert.equal(historyCount(db), rows, name);
  }
  // The same value again is no change.
  const { db, service } = setup({ ownerVerifies: true });
  implementedBy(service, agent('conv-impl'));
  verify(service, agent('conv-check'), { commitCheck: check('ok') });
  service.editSlice(owner, 'alpha', 's1', { title: 'One', notes: 'only the notes' });
  assert.equal(verifications(db)[0].state, 'pending');
});

test('a change of the project\'s repo url or branch withdraws every waiting verification of the project', () => {
  const targets = {
    url: { url: 'https://example.com/other.git', branch: 'main' },
    branch: { url: REPO.url, branch: 'release' },
    none: null,
  };
  for (const [name, repo] of Object.entries(targets)) {
    const { db, service } = setup({ ownerVerifies: true });
    service.editSlice(owner, 'alpha', 's2', { ownerVerifies: true });
    implementedBy(service, agent('conv-impl'));
    implementedBy(service, agent('conv-impl'), 's2');
    const first = verify(service, agent('conv-check'), { commitCheck: check('ok') });
    const second = service.setSliceState(agent('conv-check'), 'alpha', 's2',
      { state: 'verified', checkNote: 'ran the tests', commit: COMMIT }, { commitCheck: check('ok') });
    assert.equal(second.status, 'awaiting_owner');
    // Agents do not change the target.
    assert.throws(() => service.updateProject(agent('conv-check'), 'alpha', { repo }), code(E.ownerOnly), name);
    assert.equal(verifications(db).filter((row) => row.state === 'pending').length, 2, name);

    const updated = service.updateProject(owner, 'alpha', { repo });
    assert.equal(updated.verificationsWithdrawn, 2, name);
    assert.deepEqual(verifications(db).map((row) => row.state), ['withdrawn', 'withdrawn'], name);
    const last = db.prepare('SELECT * FROM project_history ORDER BY seq DESC').get();
    assert.equal(last.action, 'project.update', name);
    assert.equal(JSON.parse(last.after_json).verificationsWithdrawn, 2, name);
    for (const { verificationId } of [first, second]) {
      const answer = service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' });
      assert.equal(answer.alreadyDecided, true, name);
      assert.equal(answer.verification, 'withdrawn', name);
    }
    assert.deepEqual([sliceRow(db).state, sliceRow(db, 's2').state], ['implemented', 'implemented'], name);
  }
});

test('a check time more than five minutes ahead of this relay\'s clock is refused; an older one is not', () => {
  // The relay's clock in setup() is 10:00.
  const { db, service } = setup();
  implementedBy(service, agent('conv-impl'));
  assert.throws(() => verify(service, agent('conv-check'), { commitCheck: check('ok', { checkedAt: '2026-12-01T11:00:00.000Z' }) }), (error) => {
    assert.equal(error.code, E.evidenceRequired);
    assert.equal(error.details.detail, 'check time is in the future');
    return true;
  });
  assert.equal(sliceRow(db).state, 'implemented');
  assert.equal(verify(service, agent('conv-check'), { commitCheck: check('ok', { checkedAt: '2026-12-01T10:01:00.000Z' }) }).state, 'verified');

  const queued = setup();
  implementedBy(queued.service, agent('conv-impl'));
  assert.equal(verify(queued.service, agent('conv-check'), { commitCheck: check('ok', { checkedAt: '2026-11-20T08:00:00.000Z' }) }).state, 'verified');
});

test('owner verifies: a drop, a reopen or the owner\'s own verify withdraws the waiting verification', () => {
  const moves = {
    drop: (service) => service.setSliceState(owner, 'alpha', 's1', { state: 'dropped', note: 'not needed' }),
    reopen: (service) => service.setSliceState(agent('conv-third'), 'alpha', 's1', { state: 'in_progress', note: 'found a gap' }),
    ownerVerify: (service) => service.setSliceState(owner, 'alpha', 's1', { state: 'verified', checkNote: 'saw it myself' }),
  };
  for (const [name, move] of Object.entries(moves)) {
    const { db, service } = setup({ ownerVerifies: true });
    implementedBy(service, agent('conv-impl'));
    const { verificationId } = verify(service, agent('conv-check'), { commitCheck: check('ok') });
    move(service);
    assert.equal(verifications(db)[0].state, 'withdrawn', name);
    const before = sliceRow(db);
    const rows = historyCount(db);
    const answer = service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' });
    assert.equal(answer.alreadyDecided, true, name);
    assert.equal(answer.verification, 'withdrawn', name);
    assert.deepEqual(sliceRow(db), before, name);
    assert.equal(historyCount(db), rows, name);
  }
});

test('a pending row on a slice that is no longer implemented is treated as withdrawn', () => {
  const { db, service } = setup({ ownerVerifies: true });
  implementedBy(service, agent('conv-impl'));
  const { verificationId } = verify(service, agent('conv-check'), { commitCheck: check('ok') });
  // A row the withdrawal missed (written by an older relay, say).
  db.prepare("UPDATE project_slices SET state = 'in_progress' WHERE key = 's1'").run();
  const answer = service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' });
  assert.equal(answer.alreadyDecided, true);
  assert.equal(verifications(db)[0].state, 'withdrawn');
  assert.equal(sliceRow(db).state, 'in_progress');
});

test('an unknown verification id, or one of another project, is not found', () => {
  const { service } = setup({ ownerVerifies: true });
  service.createProject(owner, { key: 'beta', name: 'Beta' });
  service.addMilestone(owner, 'beta', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'beta', { milestone: 'm1', key: 'b1', title: 'B one', ownerVerifies: true });
  service.setSliceState(agent('conv-impl'), 'beta', 'b1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'beta', 'b1', { state: 'implemented' });
  const { verificationId } = service.setSliceState(agent('conv-check'), 'beta', 'b1', { state: 'verified', checkNote: 'x' });
  for (const id of ['vrf_none', '', verificationId]) {
    assert.throws(() => service.decideVerification(owner, 'alpha', id, { decision: 'verify' }), (error) => {
      assert.equal(error.code, E.verificationNotFound);
      assert.equal(error.status, 404);
      return true;
    });
  }
  assert.equal(service.decideVerification(owner, 'beta', verificationId, { decision: 'verify' }).state, 'verified');
});

test('a decision goes through the write frame: write id dedupe and the version check', () => {
  const { db, service } = setup({ ownerVerifies: true });
  implementedBy(service, agent('conv-impl'));
  const { verificationId } = verify(service, agent('conv-check'), { commitCheck: check('ok') });
  const version = sliceRow(db).version;
  assert.throws(() => service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' }, { version: version - 1 }), code(E.conflict));
  const first = service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' }, { writeId: 'w-1', version });
  const second = service.decideVerification(owner, 'alpha', verificationId, { decision: 'verify' }, { writeId: 'w-1', version });
  assert.equal(first.state, 'verified');
  assert.equal(second.duplicate, true);
  assert.equal(sliceRow(db).version, version + 1);
});

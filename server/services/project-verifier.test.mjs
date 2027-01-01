import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { CommitCheckInputError } from './project-commit-check.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { PIPELINE_ENGINE_CREATOR } from './project-slice-rules.mjs';
import { createProjectVerifier } from './project-verifier.mjs';

const SELF = 'relay-a-instance';
const OTHER_RELAY = 'relay-b-instance';
const THIRD_RELAY = 'relay-c-instance';
const COMMIT = 'e'.repeat(40);
const REPO = { url: 'https://example.com/demo.git', branch: 'main' };
const E = PROJECT_ERRORS;
// A workspace path that must not leave the verifier.
const SECRET_DIR = path.join(os.tmpdir(), 'verifier-workspace-q7z');

function database() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, compacted_from TEXT, compacted_into TEXT, origin_json TEXT,
      runtime_workspace_root_path TEXT, configured_workspace_root_path TEXT);
    CREATE TABLE runtime_sessions (conversation_id TEXT NOT NULL UNIQUE, provider_type TEXT NOT NULL DEFAULT 'github');
  `);
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  return db;
}

function addConversation(db, id, { from = null, into = null, origin = null, runtime = null, configured = null, provider = null } = {}) {
  db.prepare(`INSERT INTO conversations (id, compacted_from, compacted_into, origin_json, runtime_workspace_root_path,
    configured_workspace_root_path) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, from, into, origin ? JSON.stringify(origin) : null, runtime, configured);
  if (provider) db.prepare('INSERT INTO runtime_sessions (conversation_id, provider_type) VALUES (?, ?)').run(id, provider);
}

// A compaction: `from` → `to`.
function compact(db, from, to, fields = {}) {
  addConversation(db, to, { from, ...fields });
  db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run(to, from);
}

const localOrigin = (conversationId) => ({ local: true, relayId: SELF, conversationId });

function fakeChecker(answer = { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: '2026-12-01T09:00:00.000Z' }) {
  const calls = [];
  return {
    calls,
    async checkCommit(input) {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(input) : answer;
    },
  };
}

const ids = (lineage) => lineage.map((item) => `${item.relayId}/${item.conversationId}`);

test('the lineage is the root, then each creator; a compaction is the same session', () => {
  const db = database();
  addConversation(db, 'conv-parent');
  addConversation(db, 'conv-s1', { origin: localOrigin('conv-parent') });
  compact(db, 'conv-s1', 'conv-s1b');
  // A child made by the compacted S1 names S1's latest id as its creator.
  addConversation(db, 'conv-s2', { origin: localOrigin('conv-s1b') });
  compact(db, 'conv-s2', 'conv-s2b');
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });

  const s1b = verifier.verifierContext('conv-s1b');
  assert.equal(s1b.conversationId, 'conv-s1');
  assert.deepEqual(ids(s1b.lineage), [`${SELF}/conv-s1`, `${SELF}/conv-parent`]);
  assert.equal(s1b.lineageUnknown, false);

  const s2b = verifier.verifierContext('conv-s2b');
  assert.equal(s2b.conversationId, 'conv-s2');
  assert.deepEqual(ids(s2b.lineage), [`${SELF}/conv-s2`, `${SELF}/conv-s1`, `${SELF}/conv-parent`]);

  const parent = verifier.verifierContext('conv-parent');
  assert.deepEqual(ids(parent.lineage), [`${SELF}/conv-parent`]);
  assert.equal(parent.lineageUnknown, false);
});

test('a creator on another relay adds its entry and the lineage its relay recorded; without one the lineage is unknown', () => {
  const db = database();
  addConversation(db, 'conv-x', { origin: { relayId: OTHER_RELAY, conversationId: 'conv-far', lineage: [{ relayId: OTHER_RELAY, conversationId: 'conv-far' }, { relayId: THIRD_RELAY, conversationId: 'conv-farther' }] } });
  addConversation(db, 'conv-y', { origin: { relayId: OTHER_RELAY, conversationId: 'conv-far' } });
  addConversation(db, 'conv-z', { origin: { relayId: OTHER_RELAY, conversationId: 'conv-far', lineage: [{ relayId: OTHER_RELAY }] } });
  addConversation(db, 'conv-w', { origin: { relayId: OTHER_RELAY, conversationId: 'conv-far', lineage: 'conv-far' } });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });

  const x = verifier.verifierContext('conv-x');
  assert.deepEqual(ids(x.lineage), [`${SELF}/conv-x`, `${OTHER_RELAY}/conv-far`, `${THIRD_RELAY}/conv-farther`]);
  assert.equal(x.lineageUnknown, false);
  for (const id of ['conv-y', 'conv-z', 'conv-w']) {
    const context = verifier.verifierContext(id);
    assert.equal(context.lineageUnknown, true, id);
    assert.deepEqual(ids(context.lineage).slice(0, 2), [`${SELF}/${id}`, `${OTHER_RELAY}/conv-far`], id);
  }
});

test('a line longer than eight, a loop, or an unknown session gives an unknown lineage', () => {
  const db = database();
  addConversation(db, 'conv-0');
  for (let i = 1; i <= 9; i += 1) addConversation(db, `conv-${i}`, { origin: localOrigin(`conv-${i - 1}`) });
  addConversation(db, 'conv-loop-a', { origin: localOrigin('conv-loop-b') });
  addConversation(db, 'conv-loop-b', { origin: localOrigin('conv-loop-a') });
  addConversation(db, 'conv-c1', { from: 'conv-c2', into: 'conv-c2' });
  addConversation(db, 'conv-c2', { from: 'conv-c1', into: 'conv-c1' });
  addConversation(db, 'conv-orphan', { origin: localOrigin('conv-gone') });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });

  const eight = verifier.verifierContext('conv-7');
  assert.equal(eight.lineage.length, 8);
  assert.equal(eight.lineageUnknown, false);
  const nine = verifier.verifierContext('conv-8');
  assert.equal(nine.lineage.length, 8);
  assert.equal(nine.lineageUnknown, true);
  assert.equal(nine.lineage[0].conversationId, 'conv-8');
  for (const id of ['conv-loop-a', 'conv-c1', 'conv-orphan', 'conv-none', '']) {
    assert.equal(verifier.verifierContext(id).lineageUnknown, true, id);
  }
});

test('a compaction whose earlier row is gone gives an unknown lineage, also further up the line', () => {
  const db = database();
  addConversation(db, 'conv-a', { from: 'conv-gone-a' });
  addConversation(db, 'conv-b');
  compact(db, 'conv-b', 'conv-b2');
  db.prepare('UPDATE conversations SET compacted_from = ? WHERE id = ?').run('conv-gone-b', 'conv-b');
  addConversation(db, 'conv-child', { origin: localOrigin('conv-b2') });
  addConversation(db, 'conv-whole');
  compact(db, 'conv-whole', 'conv-whole2');
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });

  for (const id of ['conv-a', 'conv-b', 'conv-b2', 'conv-child']) {
    assert.equal(verifier.verifierContext(id).lineageUnknown, true, id);
  }
  const whole = verifier.verifierContext('conv-whole2');
  assert.equal(whole.lineageUnknown, false);
  assert.equal(whole.conversationId, 'conv-whole');
});

test('an origin that names no creator session gives an unknown lineage; only a row without an origin ends the line', () => {
  const db = database();
  addConversation(db, 'conv-relay-only', { origin: { relayId: OTHER_RELAY } });
  addConversation(db, 'conv-relay-verified', {
    origin: { relayId: OTHER_RELAY, verified: true, lineage: [{ relayId: OTHER_RELAY, conversationId: 'conv-far' }] },
  });
  addConversation(db, 'conv-local-only', { origin: { local: true, relayId: SELF } });
  addConversation(db, 'conv-empty', { origin: {} });
  addConversation(db, 'conv-unreadable');
  db.prepare('UPDATE conversations SET origin_json = ? WHERE id = ?').run('{not json', 'conv-unreadable');
  addConversation(db, 'conv-owner');
  addConversation(db, 'conv-owner-child', { origin: localOrigin('conv-owner') });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });

  for (const id of ['conv-relay-only', 'conv-relay-verified', 'conv-local-only', 'conv-empty', 'conv-unreadable']) {
    const context = verifier.verifierContext(id);
    assert.equal(context.lineageUnknown, true, id);
    assert.deepEqual(ids(context.lineage), [`${SELF}/${id}`], id);
  }
  assert.equal(verifier.verifierContext('conv-owner').lineageUnknown, false);
  const child = verifier.verifierContext('conv-owner-child');
  assert.equal(child.lineageUnknown, false);
  assert.deepEqual(ids(child.lineage), [`${SELF}/conv-owner-child`, `${SELF}/conv-owner`]);
});

test('a session the pipeline engine made ends its line; a claim of the engine that is not bound here stays unknown', () => {
  const db = database();
  addConversation(db, 'conv-step', { origin: localOrigin(PIPELINE_ENGINE_CREATOR) });
  compact(db, 'conv-step', 'conv-step2');
  addConversation(db, 'conv-step-child', { origin: localOrigin('conv-step2') });
  // The engine's word from another relay, unbound, or not this relay's loopback.
  addConversation(db, 'conv-far-engine', { origin: { relayId: OTHER_RELAY, conversationId: PIPELINE_ENGINE_CREATOR, verified: true } });
  addConversation(db, 'conv-unbound-engine', { origin: { local: true, relayId: SELF, conversationId: PIPELINE_ENGINE_CREATOR, verified: false } });
  addConversation(db, 'conv-self-engine', { origin: { relayId: SELF, conversationId: PIPELINE_ENGINE_CREATOR } });
  addConversation(db, 'conv-no-creator', { origin: { local: true, relayId: SELF } });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });

  const step = verifier.verifierContext('conv-step2');
  assert.equal(step.lineageUnknown, false);
  assert.equal(step.conversationId, 'conv-step');
  assert.deepEqual(ids(step.lineage), [`${SELF}/conv-step`]);
  assert.equal(verifier.lineStop('conv-step2'), null);
  const child = verifier.verifierContext('conv-step-child');
  assert.equal(child.lineageUnknown, false);
  assert.deepEqual(ids(child.lineage), [`${SELF}/conv-step-child`, `${SELF}/conv-step`]);

  for (const id of ['conv-far-engine', 'conv-unbound-engine', 'conv-self-engine', 'conv-no-creator']) {
    assert.equal(verifier.verifierContext(id).lineageUnknown, true, id);
  }
  assert.equal(verifier.lineStop('conv-no-creator'), 'unread');
});

test('the check runs in the latest compaction\'s workspace and answers no path', async () => {
  const db = database();
  addConversation(db, 'conv-check', { runtime: path.join(SECRET_DIR, 'old') });
  compact(db, 'conv-check', 'conv-check2', { runtime: SECRET_DIR, configured: path.join(SECRET_DIR, 'configured') });
  addConversation(db, 'conv-configured', { configured: SECRET_DIR });
  const checker = fakeChecker({
    result: 'ok', ref: 'refs/remotes/origin/main', remote: 'origin', checkedAt: '2026-12-01T09:00:00.000Z',
    detail: `fatal: ${SECRET_DIR}`, gitVersion: '2.50.1', objectFormat: 'sha1',
  });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker });

  const result = await verifier.checkForVerify({ conversationId: 'conv-check', repo: REPO, commit: COMMIT.toUpperCase() });
  assert.equal(checker.calls.length, 1);
  assert.equal(checker.calls[0].cwd, SECRET_DIR);
  assert.equal(checker.calls[0].commit, COMMIT);
  assert.deepEqual(checker.calls[0].repo, REPO);
  assert.deepEqual(Object.keys(result).sort(), ['checkedAt', 'commit', 'evidence', 'limit', 'ref', 'relayId', 'remote', 'result']);
  assert.equal(result.relayId, SELF);
  assert.equal(result.commit, COMMIT);
  assert.match(result.evidence, /^on origin\/main /);
  assert.equal(JSON.stringify(result).includes('verifier-workspace-q7z'), false);

  await verifier.checkForVerify({ conversationId: 'conv-configured', repo: REPO, commit: COMMIT });
  assert.equal(checker.calls[1].cwd, SECRET_DIR);
});

test('no repo: no check; a cloud session or one without a workspace: pending no_checkout without git', async () => {
  const db = database();
  addConversation(db, 'conv-cloud', { runtime: SECRET_DIR, provider: 'claude-cloud' });
  addConversation(db, 'conv-bare');
  addConversation(db, 'conv-local', { runtime: SECRET_DIR, provider: 'claude' });
  const checker = fakeChecker();
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker, now: () => Date.parse('2026-12-01T11:00:00Z') });

  assert.equal(await verifier.checkForVerify({ conversationId: 'conv-local', repo: null, commit: COMMIT }), null);
  for (const conversationId of ['conv-cloud', 'conv-bare', 'conv-unknown']) {
    const result = await verifier.checkForVerify({ conversationId, repo: REPO, commit: COMMIT });
    assert.equal(result.result, 'pending', conversationId);
    assert.equal(result.reason, 'no_checkout', conversationId);
    assert.equal(result.checkedAt, '2026-12-01T11:00:00.000Z');
    assert.match(result.evidence, /no local checkout/);
  }
  assert.equal(checker.calls.length, 0);
});

test('a commit or repo the check cannot use is PROJECT_INVALID, with no path', async () => {
  const db = database();
  addConversation(db, 'conv-check', { runtime: SECRET_DIR });
  for (const [errorCode, field] of [['invalid_commit', 'commit'], ['not_a_commit', 'commit'], ['invalid_branch', 'repo'], ['invalid_repo', 'repo']]) {
    const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker(new CommitCheckInputError(errorCode, `bad ${SECRET_DIR}`)) });
    await assert.rejects(verifier.checkForVerify({ conversationId: 'conv-check', repo: REPO, commit: 'abc' }), (error) => {
      assert.ok(error instanceof ProjectError);
      assert.equal(error.code, E.invalid);
      assert.equal(error.details.field, field);
      if (field === 'commit') assert.equal(error.message, 'pass the full commit id');
      assert.equal(JSON.stringify({ message: error.message, details: error.details }).includes('verifier-workspace-q7z'), false);
      return true;
    });
  }
  const failing = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker(new Error('boom')) });
  await assert.rejects(failing.checkForVerify({ conversationId: 'conv-check', repo: REPO, commit: COMMIT }), /boom/);
});

// The verifier's answers as the service's actor and parameter.
function actorOf(verifier, conversationId) {
  const context = verifier.verifierContext(conversationId);
  return { kind: 'agent', relayId: SELF, relayName: 'relay A', rights: [], ...context };
}

function projectWith(db, repo) {
  let n = 0;
  const service = createProjectService({ db, selfRelayId: SELF, randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}` });
  service.createProject({ kind: 'person' }, { key: 'alpha', name: 'Alpha', repo });
  service.addMilestone({ kind: 'person' }, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice({ kind: 'person' }, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  return service;
}

function dump(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'project%'").all().map((row) => row.name);
  return JSON.stringify(tables.map((name) => db.prepare(`SELECT * FROM ${name}`).all()));
}

test('verifier and service: the compacted implementer and its compacted child are refused, a sibling verifies, no path is stored', async () => {
  const db = database();
  addConversation(db, 'conv-parent');
  addConversation(db, 'conv-s1', { origin: localOrigin('conv-parent'), runtime: SECRET_DIR });
  compact(db, 'conv-s1', 'conv-s1b', { runtime: SECRET_DIR });
  addConversation(db, 'conv-s2', { origin: localOrigin('conv-s1b') });
  compact(db, 'conv-s2', 'conv-s2b', { runtime: SECRET_DIR });
  addConversation(db, 'conv-sib', { origin: localOrigin('conv-parent'), runtime: SECRET_DIR });
  addConversation(db, 'conv-far-child', { origin: { relayId: OTHER_RELAY, conversationId: 'conv-far' }, runtime: SECRET_DIR });
  const checker = fakeChecker((input) => ({ result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: '2026-12-01T09:00:00.000Z', detail: input.cwd }));
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker });
  const service = projectWith(db, REPO);

  service.setSliceState(actorOf(verifier, 'conv-s1'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actorOf(verifier, 'conv-s1'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });

  const errors = [];
  const tryVerify = async (conversationId) => {
    const commitCheck = await verifier.checkForVerify({ conversationId, repo: REPO, commit: COMMIT });
    try {
      return service.setSliceState(actorOf(verifier, conversationId), 'alpha', 's1',
        { state: 'verified', checkNote: 'ran it', commit: COMMIT }, { commitCheck });
    } catch (error) {
      errors.push(error);
      return error;
    }
  };
  assert.equal((await tryVerify('conv-s1b')).code, E.sameSession);
  assert.equal((await tryVerify('conv-s2b')).code, E.sameSession);
  assert.equal((await tryVerify('conv-far-child')).code, E.lineageUnknown);
  const answer = await tryVerify('conv-sib');
  assert.equal(answer.state, 'verified');

  const stored = db.prepare("SELECT verified_json, commit_check FROM project_slices WHERE key = 's1'").get();
  assert.equal(stored.commit_check, 'ok');
  assert.equal(JSON.parse(stored.verified_json).check.relayId, SELF);
  const everything = JSON.stringify([answer, errors.map((error) => ({ message: error.message, details: error.details })), dump(db)]);
  assert.equal(everything.includes('verifier-workspace-q7z'), false);
});

test('verifier and service: the implementer\'s compaction is refused after its first row is deleted, and so is an origin without a creator session', async () => {
  const db = database();
  addConversation(db, 'conv-s1', { runtime: SECRET_DIR });
  compact(db, 'conv-s1', 'conv-s1b', { runtime: SECRET_DIR });
  addConversation(db, 'conv-relay-only', { origin: { relayId: OTHER_RELAY }, runtime: SECRET_DIR });
  addConversation(db, 'conv-relay-verified', {
    origin: { relayId: OTHER_RELAY, verified: true, lineage: [{ relayId: OTHER_RELAY, conversationId: 'conv-far' }] },
    runtime: SECRET_DIR,
  });
  addConversation(db, 'conv-sib', { runtime: SECRET_DIR });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const service = projectWith(db, REPO);
  service.setSliceState(actorOf(verifier, 'conv-s1'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actorOf(verifier, 'conv-s1'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  db.prepare('DELETE FROM conversations WHERE id = ?').run('conv-s1');

  for (const conversationId of ['conv-s1b', 'conv-relay-only', 'conv-relay-verified']) {
    const commitCheck = await verifier.checkForVerify({ conversationId, repo: REPO, commit: COMMIT });
    assert.throws(() => service.setSliceState(actorOf(verifier, conversationId), 'alpha', 's1',
      { state: 'verified', checkNote: 'ran it', commit: COMMIT }, { commitCheck }), (error) => {
      assert.equal(error.code, E.lineageUnknown, conversationId);
      return true;
    });
  }
  assert.equal(db.prepare("SELECT state FROM project_slices WHERE key = 's1'").get().state, 'implemented');
  const commitCheck = await verifier.checkForVerify({ conversationId: 'conv-sib', repo: REPO, commit: COMMIT });
  assert.equal(service.setSliceState(actorOf(verifier, 'conv-sib'), 'alpha', 's1',
    { state: 'verified', checkNote: 'ran it', commit: COMMIT }, { commitCheck }).state, 'verified');
});

// Step sessions of one run: siblings the engine made, none the other's ancestor.
function stepSessions(db) {
  for (const id of ['conv-implement', 'conv-check', 'conv-maintain']) {
    addConversation(db, id, { origin: localOrigin(PIPELINE_ENGINE_CREATOR), runtime: SECRET_DIR });
  }
  // A session the implement step started itself, and the engine's word from another relay.
  addConversation(db, 'conv-implement-child', { origin: localOrigin('conv-implement'), runtime: SECRET_DIR });
  addConversation(db, 'conv-far-engine', { origin: { relayId: OTHER_RELAY, conversationId: PIPELINE_ENGINE_CREATOR, verified: true }, runtime: SECRET_DIR });
}

test('verifier and service: a check step session verifies what another step session implemented; the implementer and its line are still refused', async () => {
  const db = database();
  stepSessions(db);
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const service = projectWith(db, REPO);
  service.setSliceState(actorOf(verifier, 'conv-implement'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actorOf(verifier, 'conv-implement'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });

  const verify = async (conversationId) => {
    const commitCheck = await verifier.checkForVerify({ conversationId, repo: REPO, commit: COMMIT });
    return () => service.setSliceState(actorOf(verifier, conversationId), 'alpha', 's1',
      { state: 'verified', checkNote: 'ran it', commit: COMMIT }, { commitCheck });
  };
  for (const [conversationId, code] of [['conv-implement', E.sameSession], ['conv-implement-child', E.sameSession], ['conv-far-engine', E.lineageUnknown]]) {
    assert.throws(await verify(conversationId), (error) => {
      assert.equal(error.code, code, conversationId);
      return true;
    });
  }
  assert.equal(db.prepare("SELECT state FROM project_slices WHERE key = 's1'").get().state, 'implemented');
  const answer = (await verify('conv-check'))();
  assert.equal(answer.state, 'verified');
  const stored = JSON.parse(db.prepare("SELECT verified_json FROM project_slices WHERE key = 's1'").get().verified_json);
  assert.equal(stored.by.conversationId, 'conv-check');
});

test('verifier and service: a maintainer step session counts a pending check again and marks the slice merged; the implement step does not count', async () => {
  const db = database();
  stepSessions(db);
  let answer = { result: 'pending', reason: 'timeout', checkedAt: '2026-12-01T09:00:00.000Z' };
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker(() => answer) });
  const service = projectWith(db, REPO);
  const maintainer = () => ({ ...actorOf(verifier, 'conv-maintain'), rights: ['slices'] });
  service.setSliceState(actorOf(verifier, 'conv-implement'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actorOf(verifier, 'conv-implement'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  let commitCheck = await verifier.checkForVerify({ conversationId: 'conv-check', repo: REPO, commit: COMMIT });
  assert.equal(service.setSliceState(actorOf(verifier, 'conv-check'), 'alpha', 's1',
    { state: 'verified', checkNote: 'ran it', commit: COMMIT }, { commitCheck }).state, 'verified');

  answer = { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: new Date().toISOString() };
  commitCheck = await verifier.checkForVerify({ conversationId: 'conv-implement', repo: REPO, commit: COMMIT });
  const own = service.setSliceState(actorOf(verifier, 'conv-implement'), 'alpha', 's1', { state: 'verified' }, { commitCheck });
  assert.equal(own.unchanged, true);
  assert.match(own.note, /implemented this slice/);

  commitCheck = await verifier.checkForVerify({ conversationId: 'conv-maintain', repo: REPO, commit: COMMIT });
  const rechecked = service.setSliceState(maintainer(), 'alpha', 's1', { state: 'verified' }, { commitCheck });
  assert.equal(rechecked.rechecked, true);
  const marked = service.markMerged(maintainer(), 'alpha', 's1', { commit: COMMIT }, { commitCheck });
  assert.equal(marked.merged.commit, COMMIT);
  assert.equal(marked.merged.check.result, 'ok');
});

// The pipeline tables the walk reads, as far as it reads them.
function pipelineTables(db) {
  db.exec(`
    CREATE TABLE pipeline_runs (id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'succeeded', trigger_json TEXT, parent_run_id TEXT);
    CREATE TABLE pipeline_steps (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, conversation_id TEXT,
      created_at TEXT NOT NULL, started_at TEXT);
    CREATE TABLE pipeline_sessions (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL DEFAULT '', conversation_id TEXT NOT NULL,
      created_at TEXT NOT NULL);
  `);
}

// Rows are made in call order.
let clock = 0;
const tick = () => new Date(Date.UTC(2026, 11, 1) + (clock += 1000)).toISOString();

// A run: who started it (none: a timer, an event, a start by hand), its parent
// run, the sessions its steps ran in, its executor rows and its state.
function addRun(db, id, { actor = null, parent = null, steps = [], sessions = [], trigger = undefined, state = 'succeeded' } = {}) {
  const triggerJson = trigger !== undefined ? trigger : JSON.stringify({ kind: actor ? 'agent' : 'manual', ...(actor ? { actor } : {}) });
  db.prepare('INSERT INTO pipeline_runs (id, state, trigger_json, parent_run_id) VALUES (?, ?, ?, ?)').run(id, state, triggerJson, parent);
  for (const conversationId of steps) {
    const when = tick();
    db.prepare('INSERT INTO pipeline_steps (run_id, conversation_id, created_at, started_at) VALUES (?, ?, ?, ?)').run(id, conversationId, when, when);
  }
  for (const conversationId of sessions) db.prepare('INSERT INTO pipeline_sessions (run_id, conversation_id, created_at) VALUES (?, ?, ?)').run(id, conversationId, tick());
}

const runState = (db, id, state) => db.prepare('UPDATE pipeline_runs SET state = ? WHERE id = ?').run(state, id);

const agentActor = (conversationId, relayId = SELF) => ({ kind: 'agent', relayId, conversationId });

test('a step session\'s line goes on at the session that started its run, or its parent run\'s; without a starter it ends at the engine', () => {
  const db = database();
  pipelineTables(db);
  addConversation(db, 'conv-owner');
  addConversation(db, 'conv-starter', { origin: localOrigin('conv-owner') });
  compact(db, 'conv-starter', 'conv-starter2');
  for (const id of ['conv-step', 'conv-step-row', 'conv-child-step', 'conv-timer-step', 'conv-peer-step', 'conv-gone-step', 'conv-bad-step']) {
    addConversation(db, id, { origin: localOrigin(PIPELINE_ENGINE_CREATOR) });
  }
  compact(db, 'conv-step', 'conv-step2');
  // The step ran in the session's compaction; another run's executor row names a session.
  addRun(db, 'run-agent', { actor: agentActor('conv-starter2'), steps: ['conv-step2'], sessions: ['conv-step-row'] });
  addRun(db, 'run-child', { parent: 'run-agent', steps: ['conv-child-step'] });
  addRun(db, 'run-timer', { steps: ['conv-timer-step'] });
  addRun(db, 'run-peer', { actor: { kind: 'peer', relayId: OTHER_RELAY, conversationId: 'conv-far' }, steps: ['conv-peer-step'] });
  db.prepare('INSERT INTO pipeline_steps (run_id, conversation_id, created_at) VALUES (?, ?, ?)').run('run-gone', 'conv-gone-step', tick());
  addRun(db, 'run-bad', { trigger: '{not json', steps: ['conv-bad-step'] });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });

  const starterLine = [`${SELF}/conv-starter`, `${SELF}/conv-owner`];
  assert.deepEqual(ids(verifier.verifierContext('conv-step2').lineage), [`${SELF}/conv-step`, ...starterLine]);
  assert.deepEqual(ids(verifier.verifierContext('conv-step-row').lineage), [`${SELF}/conv-step-row`, ...starterLine]);
  assert.deepEqual(ids(verifier.verifierContext('conv-child-step').lineage), [`${SELF}/conv-child-step`, ...starterLine]);
  const timer = verifier.verifierContext('conv-timer-step');
  assert.equal(timer.lineageUnknown, false);
  assert.deepEqual(ids(timer.lineage), [`${SELF}/conv-timer-step`]);
  // A starter on another relay comes without its line; a run that is gone or cannot be read is not known.
  assert.equal(verifier.verifierContext('conv-peer-step').lineageUnknown, true);
  assert.equal(verifier.lineStop('conv-peer-step'), 'no_line');
  for (const id of ['conv-gone-step', 'conv-bad-step']) {
    assert.equal(verifier.verifierContext(id).lineageUnknown, true, id);
    assert.equal(verifier.lineStop(id), 'unread', id);
  }
});

test('a conversation that has the engine\'s id anyway is walked as any creator', () => {
  const db = database();
  addConversation(db, PIPELINE_ENGINE_CREATOR, { origin: localOrigin('conv-owner') });
  addConversation(db, 'conv-owner');
  addConversation(db, 'conv-step', { origin: localOrigin(PIPELINE_ENGINE_CREATOR) });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  assert.deepEqual(ids(verifier.verifierContext('conv-step').lineage),
    [`${SELF}/conv-step`, `${SELF}/${PIPELINE_ENGINE_CREATOR}`, `${SELF}/conv-owner`]);
});

test('verifier and service: a run started by the implementer cannot verify or count a check of its slice; an unrelated starter and a run without one can', async () => {
  const db = database();
  pipelineTables(db);
  stepSessions(db);
  addConversation(db, 'conv-worker', { runtime: SECRET_DIR });
  addConversation(db, 'conv-worker-child', { origin: localOrigin('conv-worker'), runtime: SECRET_DIR });
  addConversation(db, 'conv-other', { runtime: SECRET_DIR });
  for (const id of ['conv-own-check', 'conv-own-maintain', 'conv-other-check']) {
    addConversation(db, id, { origin: localOrigin(PIPELINE_ENGINE_CREATOR), runtime: SECRET_DIR });
  }
  addRun(db, 'run-own', { actor: agentActor('conv-worker-child'), steps: ['conv-own-check', 'conv-own-maintain'] });
  addRun(db, 'run-other', { actor: agentActor('conv-other'), steps: ['conv-other-check'] });
  addRun(db, 'run-timer', { steps: ['conv-check', 'conv-maintain'] });
  let answer = { result: 'pending', reason: 'timeout', checkedAt: '2026-12-01T09:00:00.000Z' };
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker(() => answer) });
  const service = projectWith(db, REPO);
  service.setSliceState(actorOf(verifier, 'conv-worker'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actorOf(verifier, 'conv-worker'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  const book = async (conversationId, input, extra = {}) => {
    const commitCheck = await verifier.checkForVerify({ conversationId, repo: REPO, commit: COMMIT });
    return () => service.setSliceState({ ...actorOf(verifier, conversationId), ...extra }, 'alpha', 's1', input, { commitCheck });
  };
  const verified = { state: 'verified', checkNote: 'ran it', commit: COMMIT };

  // The worker's run: its check step is refused (self-verify).
  assert.throws(await book('conv-own-check', verified), (error) => {
    assert.equal(error.code, E.sameSession);
    return true;
  });
  assert.equal(db.prepare("SELECT state FROM project_slices WHERE key = 's1'").get().state, 'implemented');
  // An unrelated starter's run verifies (pending check).
  assert.equal((await book('conv-other-check', verified))().state, 'verified');

  // The pending check counted again: not by the worker's run, by a run without a starter.
  answer = { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: new Date().toISOString() };
  const slices = { rights: ['slices'] };
  const own = (await book('conv-own-maintain', { state: 'verified' }, slices))();
  assert.equal(own.unchanged, true);
  assert.match(own.note, /implemented this slice/);
  assert.equal(JSON.parse(db.prepare("SELECT merged_json FROM project_slices WHERE key = 's1'").get().merged_json || 'null'), null);
  const rechecked = (await book('conv-maintain', { state: 'verified' }, slices))();
  assert.equal(rechecked.rechecked, true);
});

test('verifier and service: the check step verifies what the implement step of its own run implemented when both share a starter', async () => {
  const db = database();
  pipelineTables(db);
  stepSessions(db);
  addConversation(db, 'conv-lead', { runtime: SECRET_DIR });
  addRun(db, 'run-lead', { actor: agentActor('conv-lead'), steps: ['conv-implement', 'conv-check'] });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const service = projectWith(db, REPO);
  service.setSliceState(actorOf(verifier, 'conv-implement'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actorOf(verifier, 'conv-implement'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  assert.deepEqual(ids(verifier.verifierContext('conv-check').lineage), [`${SELF}/conv-check`, `${SELF}/conv-lead`]);
  const commitCheck = await verifier.checkForVerify({ conversationId: 'conv-check', repo: REPO, commit: COMMIT });
  assert.equal(service.setSliceState(actorOf(verifier, 'conv-check'), 'alpha', 's1',
    { state: 'verified', checkNote: 'ran it', commit: COMMIT }, { commitCheck }).state, 'verified');
});

// A kept (spawned) step session that served runs of many starters: run-1 was
// started by conv-lead (conv-lead-step is its other step); runs 2 … 10 each
// by another session; run-10 is running now.
function keptSession(db, { deepStarter = false } = {}) {
  pipelineTables(db);
  addConversation(db, 'conv-kept', { origin: localOrigin(PIPELINE_ENGINE_CREATOR), runtime: SECRET_DIR });
  addConversation(db, 'conv-kept-child', { origin: localOrigin('conv-kept'), runtime: SECRET_DIR });
  addConversation(db, 'conv-lead', { runtime: SECRET_DIR });
  addConversation(db, 'conv-lead-step', { origin: localOrigin(PIPELINE_ENGINE_CREATOR), runtime: SECRET_DIR });
  addConversation(db, 'conv-outsider', { runtime: SECRET_DIR });
  addRun(db, 'run-1', { actor: agentActor('conv-lead'), steps: ['conv-kept', 'conv-lead-step'] });
  for (let n = 2; n <= 10; n += 1) {
    const starter = `conv-starter-${n}`;
    addConversation(db, starter, { runtime: SECRET_DIR });
    addRun(db, `run-${n}`, { actor: agentActor(starter), steps: ['conv-kept'], state: n === 10 ? 'running' : 'succeeded' });
  }
  if (deepStarter) {
    // run-10's starter has a line of eight creators above it: past LINEAGE_MAX with the kept session.
    for (let k = 0; k < 8; k += 1) addConversation(db, `conv-deep-${k}`, k ? { origin: localOrigin(`conv-deep-${k - 1}`) } : {});
    db.prepare('UPDATE conversations SET origin_json = ? WHERE id = ?').run(JSON.stringify(localOrigin('conv-deep-7')), 'conv-starter-10');
  }
}

const tryBook = async (verifier, service, conversationId) => {
  const commitCheck = await verifier.checkForVerify({ conversationId, repo: REPO, commit: COMMIT });
  try {
    return service.setSliceState(actorOf(verifier, conversationId), 'alpha', 's1',
      { state: 'verified', checkNote: 'ran it', commit: COMMIT }, { commitCheck });
  } catch (error) {
    return error;
  }
};
const implementBy = (verifier, service, conversationId) => {
  service.setSliceState(actorOf(verifier, conversationId), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actorOf(verifier, conversationId), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
};

test('a kept step session counts only the starters of the runs it serves now: ten distinct starters, its line is known and short', () => {
  const db = database();
  keptSession(db);
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const line = () => ids(verifier.verifierContext('conv-kept').lineage);
  assert.equal(verifier.verifierContext('conv-kept').lineageUnknown, false);
  assert.deepEqual(line(), [`${SELF}/conv-kept`, `${SELF}/conv-starter-10`]);
  // A run that is open counts over a later one that ended.
  addConversation(db, 'conv-late');
  addRun(db, 'run-late', { actor: agentActor('conv-late'), steps: ['conv-kept'] });
  assert.deepEqual(line(), [`${SELF}/conv-kept`, `${SELF}/conv-starter-10`]);
  // Between runs, the latest step's run counts.
  runState(db, 'run-10', 'succeeded');
  assert.deepEqual(line(), [`${SELF}/conv-kept`, `${SELF}/conv-late`]);
});

test('verifier and service: a kept step session with ten distinct past starters books verified in its current run', async () => {
  const db = database();
  keptSession(db);
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const service = projectWith(db, REPO);
  implementBy(verifier, service, 'conv-outsider');
  assert.equal((await tryBook(verifier, service, 'conv-kept')).state, 'verified');
});

test('verifier and service: a kept step session that implemented a slice in run 1 is still refused when it verifies it in run 10', async () => {
  const db = database();
  keptSession(db);
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const service = projectWith(db, REPO);
  // Run 1 is the one it serves when it books implemented.
  runState(db, 'run-10', 'succeeded');
  runState(db, 'run-1', 'running');
  assert.deepEqual(ids(verifier.verifierContext('conv-kept').lineage), [`${SELF}/conv-kept`, `${SELF}/conv-lead`]);
  implementBy(verifier, service, 'conv-kept');
  runState(db, 'run-1', 'succeeded');
  runState(db, 'run-10', 'running');
  // In run 10 conv-lead is no longer in its line, but it implemented the slice itself.
  assert.deepEqual(ids(verifier.verifierContext('conv-kept').lineage), [`${SELF}/conv-kept`, `${SELF}/conv-starter-10`]);
  for (const id of ['conv-kept', 'conv-kept-child']) assert.equal((await tryBook(verifier, service, id)).code, E.sameSession, id);
  assert.equal(db.prepare("SELECT state FROM project_slices WHERE key = 's1'").get().state, 'implemented');
});

test('verifier and service: a kept step session in two open runs at once is judged against both starters; a booking for run A\'s slice is refused under run B', async () => {
  const db = database();
  keptSession(db);
  // run-1 (conv-lead's) is held open, run-10 runs: both are open in conv-kept.
  runState(db, 'run-1', 'holding');
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const service = projectWith(db, REPO);
  implementBy(verifier, service, 'conv-lead');
  assert.deepEqual(ids(verifier.verifierContext('conv-kept').lineage).sort(),
    [`${SELF}/conv-kept`, `${SELF}/conv-lead`, `${SELF}/conv-starter-10`].sort());
  assert.equal((await tryBook(verifier, service, 'conv-kept')).code, E.sameSession);
  // Once run A ended, only run B's starter counts and the booking goes through.
  runState(db, 'run-1', 'succeeded');
  assert.equal((await tryBook(verifier, service, 'conv-kept')).state, 'verified');
});

test('verifier and service: a kept step session\'s short line gives no session outside its current run a right: a past run\'s step and its starter are still refused', async () => {
  const db = database();
  keptSession(db);
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const service = projectWith(db, REPO);
  implementBy(verifier, service, 'conv-lead');
  // The other step of conv-lead's run 1 still has conv-lead in its line.
  assert.deepEqual(ids(verifier.verifierContext('conv-lead-step').lineage), [`${SELF}/conv-lead-step`, `${SELF}/conv-lead`]);
  for (const id of ['conv-lead', 'conv-lead-step']) assert.equal((await tryBook(verifier, service, id)).code, E.sameSession, id);
  // The current run's starter and the kept session's child keep their own lines.
  assert.deepEqual(ids(verifier.verifierContext('conv-starter-10').lineage), [`${SELF}/conv-starter-10`]);
  assert.deepEqual(ids(verifier.verifierContext('conv-kept-child').lineage),
    [`${SELF}/conv-kept-child`, `${SELF}/conv-kept`, `${SELF}/conv-starter-10`]);
  assert.equal(db.prepare("SELECT state FROM project_slices WHERE key = 's1'").get().state, 'implemented');
});

test('verifier and service: a kept step session whose current run has a genuinely deep starter line is still refused as unknown', async () => {
  const db = database();
  keptSession(db, { deepStarter: true });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker: fakeChecker() });
  const service = projectWith(db, REPO);
  implementBy(verifier, service, 'conv-outsider');
  assert.equal(verifier.verifierContext('conv-kept').lineageUnknown, true);
  assert.equal(verifier.lineStop('conv-kept'), 'overflow');
  assert.equal((await tryBook(verifier, service, 'conv-kept')).code, E.lineageUnknown);
});

// --- real git -------------------------------------------------------------

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'project-verifier-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
const FIXTURE_HOME = path.join(ROOT, 'home');
fs.mkdirSync(FIXTURE_HOME);
fs.writeFileSync(path.join(FIXTURE_HOME, 'gitconfig'), [
  '[user]', '\tname = Dev', '\temail = dev@example.com',
  '[init]', '\tdefaultBranch = main',
  '[core]', '\tautocrlf = false',
  '',
].join('\n'));
const FIXTURE_ENV = {
  PATH: process.env.PATH,
  HOME: FIXTURE_HOME,
  ...(process.env.SystemRoot ? { SYSTEMROOT: process.env.SystemRoot } : {}),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(FIXTURE_HOME, 'gitconfig'),
};
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  env: FIXTURE_ENV, encoding: 'utf8', windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const commitIn = (cwd, message) => {
  git(cwd, 'commit', '--allow-empty', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};
const fileUrl = (file) => `file://${file.replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`;

test('real git, end to end: a pushed commit verifies, a local-only one and an absent one are refused, no path is stored', async () => {
  const bare = path.join(ROOT, 'remote.git');
  const work = path.join(ROOT, 'work');
  git(ROOT, 'init', '-q', '--bare', bare);
  git(ROOT, 'clone', '-q', bare, work);
  commitIn(work, 'first');
  const pushed = commitIn(work, 'second');
  git(work, 'push', '-q', 'origin', 'main');
  const local = commitIn(work, 'local only');
  const absent = '1234567890abcdef1234567890abcdef12345678';

  const db = database();
  addConversation(db, 'conv-impl');
  addConversation(db, 'conv-check', { runtime: work });
  const verifier = createProjectVerifier({ db, selfRelayId: SELF });
  const repo = { url: fileUrl(bare), branch: 'main' };
  const service = projectWith(db, repo);
  service.setSliceState(actorOf(verifier, 'conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actorOf(verifier, 'conv-impl'), 'alpha', 's1', { state: 'implemented', commit: pushed });

  const errors = [];
  for (const [commit, expected] of [[local, 'not_on_target'], [absent, 'missing']]) {
    const commitCheck = await verifier.checkForVerify({ conversationId: 'conv-check', repo, commit });
    assert.equal(commitCheck.result, expected);
    // The refusal's words for this relay's caller name the checkout and the ref's tip; the answer does not.
    const hint = verifier.refusalHint(commitCheck);
    assert.ok(hint.startsWith(`The check read the checkout ${JSON.stringify(work)} on this relay: its origin/main is at ${pushed.slice(0, 12)}, committed `), hint);
    assert.ok(hint.includes(' fetch origin main and book again.'), hint);
    assert.equal(verifier.refusalHint({ ...commitCheck }), '', 'only the answer it gave');
    assert.equal('refTip' in commitCheck, false);
    assert.throws(() => service.setSliceState(actorOf(verifier, 'conv-check'), 'alpha', 's1',
      { state: 'verified', checkNote: 'ran it', commit }, { commitCheck }), (error) => {
      errors.push(error);
      return error.code === E.commitCheckFailed && error.details.check.result === expected;
    });
  }
  assert.equal(db.prepare("SELECT state FROM project_slices WHERE key = 's1'").get().state, 'implemented');

  const commitCheck = await verifier.checkForVerify({ conversationId: 'conv-check', repo, commit: pushed });
  assert.equal(commitCheck.result, 'ok', JSON.stringify(commitCheck));
  assert.equal(verifier.refusalHint(commitCheck), '');
  const answer = service.setSliceState(actorOf(verifier, 'conv-check'), 'alpha', 's1',
    { state: 'verified', checkNote: 'ran it', commit: pushed }, { commitCheck });
  assert.equal(answer.state, 'verified');
  const row = db.prepare("SELECT commit_check, commit_checked_at, verified_json FROM project_slices WHERE key = 's1'").get();
  assert.equal(row.commit_check, 'ok');
  assert.equal(row.commit_checked_at, commitCheck.checkedAt);
  assert.match(JSON.parse(row.verified_json).check.evidence, /^on origin\/main /);

  const everything = JSON.stringify([commitCheck, answer, errors.map((error) => ({ message: error.message, details: error.details })), dump(db)]);
  const workPath = work.replace(/\\/g, '/');
  // (The project's own repo URL names the remote beside it; the checkout's path is never stored.)
  for (const form of [work, workPath, JSON.stringify(work).slice(1, -1)]) {
    assert.equal(everything.includes(form), false, form);
  }
});

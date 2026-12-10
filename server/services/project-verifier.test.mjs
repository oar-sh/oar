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
    assert.throws(() => service.setSliceState(actorOf(verifier, 'conv-check'), 'alpha', 's1',
      { state: 'verified', checkNote: 'ran it', commit }, { commitCheck }), (error) => {
      errors.push(error);
      return error.code === E.commitCheckFailed && error.details.check.result === expected;
    });
  }
  assert.equal(db.prepare("SELECT state FROM project_slices WHERE key = 's1'").get().state, 'implemented');

  const commitCheck = await verifier.checkForVerify({ conversationId: 'conv-check', repo, commit: pushed });
  assert.equal(commitCheck.result, 'ok', JSON.stringify(commitCheck));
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

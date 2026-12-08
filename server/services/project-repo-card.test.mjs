import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createCommitChecker } from './project-commit-check.mjs';
import { createProjectParts } from './project-tool.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { REPO_PROPOSAL_KIND, repoProposalHint } from './project-repo-card.mjs';
import { PROJECT_ALREADY_DECIDED } from './project-owner-card.mjs';

// The owner's Inbox card for a proposed repository line (Confirm, Edit,
// Dismiss), one per project, and the hint a new project's answer carries
// when its creator proposed none.

const SELF = 'relay-a-instance';
const owner = { kind: 'person' };
const agent = (conversationId, relayId = SELF, relayName = 'relay A') => ({
  kind: relayId === SELF ? 'agent' : 'peer', relayId, conversationId, relayName, calledAs: conversationId, rights: [],
  lineage: [{ relayId, conversationId }],
});
const REPO = { url: 'https://example.com/demo.git', branch: 'main' };

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: SELF, logger: { warn() {} } });
  const service = parts.service();
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.createProject(owner, { key: 'beta', name: 'Beta' });
  const card = parts.repoCard({ sessionOf: (id) => ({ id, title: `Session ${id}`, startedBy: 'agent', group: null }) });
  const repoOf = (key) => JSON.parse(db.prepare('SELECT repo_json FROM projects WHERE key = ?').get(key).repo_json ?? 'null');
  return { db, parts, service, card, repoOf };
}

test('one card per project, the newest proposal only, with the line it would replace; Confirm makes it the repo line', () => {
  const { service, card, repoOf } = setup();
  service.proposeRepo(agent('conv-one'), 'alpha', { url: 'https://example.com/old.git', branch: 'main' });
  const { proposalId } = service.proposeRepo(agent('conv-two'), 'alpha', REPO);
  service.proposeRepo(agent('conv-far', 'relay-b-instance', 'relay B'), 'beta', REPO);
  const items = card.items();
  assert.equal(items.length, 2);
  const alpha = items.find((item) => item.projectKey === 'alpha');
  assert.equal(alpha.kind, REPO_PROPOSAL_KIND);
  assert.equal(alpha.id, proposalId);
  assert.deepEqual([alpha.url, alpha.branch], [REPO.url, REPO.branch]);
  assert.equal(alpha.current, null, 'the active line the card is drawn with');
  assert.equal(alpha.question, 'Use this repository for Alpha?');
  assert.deepEqual(alpha.session, { id: 'conv-two', title: 'Session conv-two', startedBy: 'agent', group: null });
  assert.equal(alpha.proposedByText, 'Session conv-two');
  assert.deepEqual(card.items({ forRemote: true }), [], 'not in a paired relay\'s view of this Inbox');

  const out = card.answer({ projectId: alpha.projectId, proposalId, decision: 'confirm', current: alpha.current });
  assert.equal(out.status, 200);
  assert.deepEqual(repoOf('alpha'), REPO);
  assert.deepEqual(card.items().map((item) => item.projectKey), ['beta']);
});

test('a paired relay\'s agent is "an agent on <relay>": its session is never looked up here', () => {
  const { service, parts } = setup();
  const looked = [];
  const card = parts.repoCard({ sessionOf: (id) => { looked.push(id); return { id, title: `Session ${id}` }; } });
  service.proposeRepo(agent('conv-far', 'relay-b-instance', 'relay B'), 'beta', REPO);
  const [beta] = card.items();
  assert.deepEqual(beta.session, { id: '', title: null, startedBy: 'agent', group: null });
  assert.equal(beta.proposedByText, 'an agent on relay B');
  assert.deepEqual(looked, []);
  // A relay without a name: still no session of this relay.
  service.proposeRepo(agent('conv-far', 'relay-c-instance', ''), 'alpha', REPO);
  assert.equal(card.items().find((item) => item.projectKey === 'alpha').proposedByText, 'an agent on another relay');
  assert.deepEqual(looked, []);
});

test('a decided proposal answers 409 PROJECT_ALREADY_DECIDED; a line changed since the card was drawn answers a conflict', () => {
  const { service, card, repoOf } = setup();
  const projectId = service.readProject('alpha', { historyLimit: 0 }).project.id;
  const first = service.proposeRepo(agent('conv-one'), 'alpha', REPO);
  assert.equal(card.answer({ projectId, proposalId: first.proposalId, decision: 'dismiss', current: null }).status, 200);
  const again = card.answer({ projectId, proposalId: first.proposalId, decision: 'confirm', current: null });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, PROJECT_ALREADY_DECIDED);
  assert.equal(again.body.alreadyDecided, true);

  const second = service.proposeRepo(agent('conv-one'), 'alpha', REPO);
  service.updateProject(owner, 'alpha', { repo: { url: 'https://example.com/meanwhile.git', branch: 'main' } });
  const stale = card.answer({ projectId, proposalId: second.proposalId, decision: 'confirm', current: null });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, E.conflict);
  assert.deepEqual(repoOf('alpha'), { url: 'https://example.com/meanwhile.git', branch: 'main' });
});

test('Edit takes the owner\'s line, refusing one git would not take; Dismiss changes no line', () => {
  const { service, card, repoOf } = setup();
  const projectId = service.readProject('alpha', { historyLimit: 0 }).project.id;
  const { proposalId } = service.proposeRepo(agent('conv-one'), 'alpha', REPO);
  const bad = card.answer({ projectId, proposalId, decision: 'edit', url: REPO.url, branch: 'a..b', current: null });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, E.invalid);
  assert.equal(card.answer({ projectId, proposalId, decision: 'edit', url: 'https://fake-token@example.com/fork.git', branch: 'release', current: null }).status, 200);
  assert.deepEqual(repoOf('alpha'), { url: 'https://example.com/fork.git', branch: 'release' });
  const next = service.proposeRepo(agent('conv-one'), 'alpha', REPO);
  const current = { url: 'https://example.com/fork.git', branch: 'release' };
  assert.equal(card.answer({ projectId, proposalId: next.proposalId, decision: 'dismiss', current }).status, 200);
  assert.deepEqual(repoOf('alpha'), current);
});

test('archived projects have no card', () => {
  const { service, card } = setup();
  service.proposeRepo(agent('conv-one'), 'alpha', REPO);
  service.updateProject(owner, 'alpha', { archived: true });
  assert.deepEqual(card.items(), []);
});

// ─── the hint of a new project without a proposal ────────────────────────────
// `readRepoLine(cwd)` is the commit checker's read-only git (hardened argv,
// short timeout): { url, branch } with branch null when detached, or { reason }.

const reading = (answer) => async () => answer;

test('a git checkout: the hint names origin without its credentials and the current branch', async () => {
  const seen = [];
  const hint = await repoProposalHint({
    cwd: '/home/dev/demo',
    readRepoLine: async (cwd) => { seen.push(cwd); return { url: 'https://user:fake-token@example.com/demo.git?x=fake-token', branch: 'main' }; },
  });
  assert.deepEqual(seen, ['/home/dev/demo']);
  assert.equal(hint.warning, 'no repository proposed');
  assert.deepEqual(hint.suggestedRepo, { url: 'https://example.com/demo.git', branch: 'main' });
  assert.match(hint.note, /update_project/);
  assert.doesNotMatch(JSON.stringify(hint), /fake-token/);
});

test('a detached checkout: the url without a branch, and the answer says so', async () => {
  const hint = await repoProposalHint({ cwd: '/home/dev/demo', readRepoLine: reading({ url: 'git@example.com:example-org/demo.git', branch: null }) });
  assert.deepEqual(hint.suggestedRepo, { url: 'git@example.com:example-org/demo.git' });
  assert.match(hint.note, /branch/);
});

test('every git slot busy: the hint gives up within its budget, the wait for a slot included, and takes no slot', async () => {
  // A git that never ends holds the checker's only slot.
  const spawned = [];
  const checker = createCommitChecker({
    gitFile: '/usr/bin/git',
    maxConcurrent: 1,
    timeoutMs: 60_000,
    statImpl: () => ({ isDirectory: () => true }),
    spawnImpl: () => { const child = new EventEmitter(); spawned.push(child); return child; },
  });
  const holder = new AbortController();
  const held = checker.readRepoLine('/home/dev/other', { signal: holder.signal }).catch((error) => error);
  assert.equal(checker.running, 1);
  // A hint that waits on: the slot frees after 2 s, so the test fails, not hangs.
  const freed = setTimeout(() => holder.abort(), 2_000);
  const seen = [];
  const started = Date.now();
  const hint = await repoProposalHint({
    cwd: '/home/dev/demo',
    timeoutMs: 50,
    readRepoLine: (cwd, options) => { seen.push(options); return checker.readRepoLine(cwd, options); },
  });
  clearTimeout(freed);
  assert.ok(Date.now() - started < 2_000, 'within the budget, not the git command\'s limit');
  assert.deepEqual(hint, { warning: 'no repository proposed' });
  assert.ok(seen[0].signal instanceof AbortSignal, 'the hint bounds the read with a signal');
  assert.equal(checker.queued, 0, 'the timed-out wait left the queue');
  assert.equal(spawned.length, 1, 'the hint ran no git');
  holder.abort();
  assert.equal((await held).name, 'AbortError');
  assert.equal(checker.running, 0, 'the slot is free again');
});

test('no checkout, no origin, a git failure, a throw or no folder at all: the warning alone', async () => {
  const cases = {
    notGit: { cwd: '/home/dev/notes', readRepoLine: reading({ reason: 'not_a_repository' }) },
    noOrigin: { cwd: '/home/dev/demo', readRepoLine: reading({ url: null, branch: 'main' }) },
    timeout: { cwd: '/home/dev/demo', readRepoLine: reading({ reason: 'timeout' }) },
    threw: { cwd: '/home/dev/demo', readRepoLine: async () => { throw new Error('spawn failed'); } },
    badUrl: { cwd: '/home/dev/demo', readRepoLine: reading({ url: 'not a url', branch: 'main' }) },
    noCwd: { cwd: '', readRepoLine: () => assert.fail('no folder, no git') },
  };
  for (const [name, input] of Object.entries(cases)) {
    const hint = await repoProposalHint(input);
    assert.equal(hint.warning, 'no repository proposed', name);
    assert.equal(hint.suggestedRepo, undefined, name);
  }
});

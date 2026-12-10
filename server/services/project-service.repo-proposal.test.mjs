import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { createProjectRepository } from '../repositories/project-repository.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService, stripRepoUrl } from './project-service.mjs';
import { planProjectWrite } from './project-peer.mjs';

// An agent's proposal of a project's repository line (url and branch): it is
// stored but not active, only the person confirms, edits or dismisses it, a
// confirm is a repo change like a Settings save, and the commit checks read
// the confirmed line alone.

const SELF = 'relay-a-instance';
const OTHER_RELAY = 'relay-b-instance';
const COMMIT = 'c'.repeat(40);
const REPO = { url: 'https://example.com/demo.git', branch: 'main' };
const AT = '2026-12-01T09:59:00.000Z';
const E = PROJECT_ERRORS;
const owner = { kind: 'person' };
const agent = (conversationId) => ({
  kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights: [],
  lineage: [{ relayId: SELF, conversationId }],
});
const peer = (conversationId) => ({
  kind: 'peer', relayId: OTHER_RELAY, conversationId, relayName: 'relay B', rights: [],
  lineage: [{ relayId: OTHER_RELAY, conversationId }],
});
const check = (result) => ({ result, commit: COMMIT, checkedAt: AT, relayId: SELF, ref: 'refs/remotes/origin/main' });

function setup({ repo = null, state } = {}) {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  let n = 0;
  // Every write at the same time: the order is the history's seq, never `at`.
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => Date.parse('2026-12-01T10:00:00Z'),
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
  });
  service.createProject(owner, { key: 'alpha', name: 'Alpha', ...(repo ? { repo } : {}), ...(state ? { state } : {}) });
  const project = () => db.prepare(`SELECT * FROM projects WHERE key = 'alpha'`).get();
  const repoOf = () => JSON.parse(project().repo_json ?? 'null');
  const rows = (like) => db.prepare('SELECT action, after_json FROM project_history WHERE action LIKE ? ORDER BY seq').all(like)
    .map((row) => ({ action: row.action, after: JSON.parse(row.after_json) }));
  const lastRepoChangeAt = () => createProjectRepository(db).lastRepoChangeAt(project().id);
  const pending = () => service.readProject('alpha', { historyLimit: 0 }).project.repoProposal;
  return { db, service, project, repoOf, rows, lastRepoChangeAt, pending };
}

const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;
const propose = (service, line = REPO, actor = agent('conv-make')) => service.proposeRepo(actor, 'alpha', line);
// A card carries the active line it was drawn with (`drawn`: {url, branch} or null).
const decide = (service, proposalId, decision, { drawn, ...line } = {}) =>
  service.decideRepoProposal(owner, 'alpha', proposalId, { decision, ...line, ...(drawn === undefined ? {} : { current: drawn }) });

test('a proposal is stored but not active: no repo line, no new version, no repo change, read_project shows it apart', () => {
  const { service, project, repoOf, rows, lastRepoChangeAt, pending } = setup();
  const before = project().version;
  const out = propose(service);
  assert.equal(out.status, 'pending');
  assert.match(out.proposalId, /^rep_/);
  assert.equal(out.version, before, 'proposing changes no version');
  assert.equal(repoOf(), null, 'the repo line stays empty');
  assert.equal(lastRepoChangeAt(), null, 'a proposal is no repo change');
  const { project: view } = service.readProject('alpha', { historyLimit: 0 });
  assert.equal(view.repo, null);
  assert.deepEqual(pending(), {
    proposalId: out.proposalId,
    url: REPO.url,
    branch: REPO.branch,
    proposedBy: { relayId: SELF, relayName: 'relay A', conversationId: 'conv-make' },
    proposedAt: '2026-12-01T10:00:00.000Z',
  });
  assert.deepEqual(rows('repo.%'), [{ action: 'repo.propose', after: { proposalId: out.proposalId, url: REPO.url, branch: REPO.branch } }]);
});

test('Confirm is a repo change: one project.update with repo_json and the proposal id, the version bumped, the proposal ended', () => {
  const { service, project, repoOf, rows, lastRepoChangeAt, pending } = setup();
  const { proposalId } = propose(service);
  const before = project().version;
  const out = decide(service, proposalId, 'confirm', { drawn: null });
  assert.equal(out.version, before + 1);
  assert.deepEqual(repoOf(), REPO);
  assert.equal(pending(), null);
  const [update] = rows('project.update');
  assert.deepEqual(update.after, { repo_json: REPO, proposalId });
  assert.ok(lastRepoChangeAt(), 'the drift rule sees the confirm as a repo change');
  const again = decide(service, proposalId, 'dismiss');
  assert.equal(again.alreadyDecided, true);
  assert.deepEqual(repoOf(), REPO);
});

test('Edit confirms the owner\'s url and branch as a project.update marked edited; Dismiss leaves the repo line as it was', () => {
  const { service, repoOf, rows, project } = setup();
  const first = propose(service);
  decide(service, first.proposalId, 'edit', { url: 'https://example.com/demo-fork.git', branch: 'release', drawn: null });
  assert.deepEqual(repoOf(), { url: 'https://example.com/demo-fork.git', branch: 'release' });
  assert.deepEqual(rows('project.update').at(-1).after, { repo_json: { url: 'https://example.com/demo-fork.git', branch: 'release' }, proposalId: first.proposalId, edited: true });
  const second = propose(service, REPO);
  assert.throws(() => decide(service, second.proposalId, 'edit', { url: 'https://example.com/x.git', branch: 'bad..name' }), code(E.invalid));

  decide(service, second.proposalId, 'dismiss');
  assert.deepEqual(repoOf(), { url: 'https://example.com/demo-fork.git', branch: 'release' });
  assert.equal(rows('repo.%').at(-1).action, 'repo.dismiss');
});

test('a confirm pins what the card showed: a repo line changed since answers a conflict, nothing changes', () => {
  const { service, repoOf, project } = setup();
  const { proposalId } = propose(service);
  // An unrelated edit moves the version but not the line: no conflict for that.
  service.updateProject(owner, 'alpha', { goal: 'Ship it' });
  service.updateProject(owner, 'alpha', { repo: { url: 'https://example.com/set-meanwhile.git', branch: 'main' } });
  for (const decision of ['confirm', 'edit']) {
    assert.throws(() => decide(service, proposalId, decision, { ...REPO, drawn: null }),
      (error) => code(E.conflict)(error) && /repository line changed/.test(error.message), decision);
  }
  assert.deepEqual(repoOf(), { url: 'https://example.com/set-meanwhile.git', branch: 'main' });
  assert.notEqual(service.readProject('alpha', { historyLimit: 0 }).project.repoProposal, null, 'it still waits');
});

test('only the person decides: an agent or a paired relay\'s agent cannot confirm, the person cannot propose', () => {
  const { service, repoOf } = setup();
  const { proposalId } = propose(service);
  for (const actor of [agent('conv-make'), agent('conv-other'), peer('conv-far')]) {
    for (const decision of ['confirm', 'edit', 'dismiss']) {
      assert.throws(() => service.decideRepoProposal(actor, 'alpha', proposalId, { decision, ...REPO }), code(E.ownerOnly), decision);
    }
    // The repo line itself stays the person's.
    assert.throws(() => service.updateProject(actor, 'alpha', { repo: REPO }), code(E.ownerOnly));
  }
  assert.equal(repoOf(), null);
  assert.throws(() => service.proposeRepo(owner, 'alpha', REPO), code(E.invalid));
});

test('after a confirm a different proposal waits for a new confirm; the confirmed line stays active', () => {
  const { service, repoOf, pending, project } = setup();
  decide(service, propose(service).proposalId, 'confirm');
  const changed = propose(service, { url: REPO.url, branch: 'release' }, agent('conv-later'));
  assert.equal(changed.status, 'pending');
  assert.deepEqual(repoOf(), REPO, 'still the confirmed line');
  decide(service, changed.proposalId, 'confirm', { drawn: REPO });
  assert.deepEqual(repoOf(), { url: REPO.url, branch: 'release' });
  assert.equal(pending(), null);
});

test('one spelling of the confirmed repo is `current`: nothing filed, and a waiting proposal is closed as superseded', () => {
  const { service, rows, pending } = setup({ repo: { url: 'git@example.com:example-org/demo.git', branch: 'main' } });
  const other = propose(service, { url: REPO.url, branch: 'release' });
  for (const url of ['https://example.com/example-org/demo', 'ssh://git@example.com/example-org/demo.git', 'https://EXAMPLE.com/example-org/demo.git/']) {
    const out = propose(service, { url, branch: 'main' }, agent('conv-later'));
    assert.equal(out.status, 'current', url);
  }
  assert.equal(pending(), null, 'no stale card stays');
  assert.deepEqual(rows('repo.%').map((row) => row.action), ['repo.propose', 'repo.supersede']);
  assert.equal(rows('repo.%')[1].after.proposalId, other.proposalId);
  assert.equal(decide(service, other.proposalId, 'confirm').alreadyDecided, true);
});

test('one proposal per project: a later one replaces the earlier by seq, one spelling of the waiting one is unchanged', () => {
  const { service, repoOf, pending } = setup();
  const first = propose(service, { url: 'git@example.com:example-org/demo.git', branch: 'main' }, agent('conv-one'));
  const again = propose(service, { url: 'https://example.com/example-org/demo.git', branch: 'main' }, agent('conv-two'));
  assert.equal(again.status, 'unchanged');
  assert.equal(again.proposalId, first.proposalId);
  const second = propose(service, { url: 'https://example.com/other.git', branch: 'main' }, peer('conv-far'));
  assert.equal(second.status, 'pending');
  // All at one time: the later seq wins.
  assert.equal(pending().proposalId, second.proposalId);
  assert.deepEqual(pending().proposedBy, { relayId: OTHER_RELAY, relayName: 'relay B', conversationId: 'conv-far' });
  // The owner never confirms a line they did not see.
  assert.equal(decide(service, first.proposalId, 'confirm').alreadyDecided, true);
  assert.equal(repoOf(), null);
});

test('the proposed url loses its credentials; a url or branch git would refuse is refused, owner/repo with a clear message', () => {
  const { service, pending } = setup();
  const stripped = {
    'https://user:fake-token@example.com/demo.git': 'https://example.com/demo.git',
    'https://example.com/demo.git?access_token=fake-token': 'https://example.com/demo.git',
    'https://example.com/demo.git#fake-token': 'https://example.com/demo.git',
    'user:fake-token@example.com:example-org/demo.git': 'user@example.com:example-org/demo.git',
    'git@example.com:example-org/other.git': 'git@example.com:example-org/other.git',
  };
  for (const [given, kept] of Object.entries(stripped)) {
    assert.equal(stripRepoUrl(given), kept, given);
    propose(service, { url: given, branch: 'main' });
    assert.equal(pending().url, kept, given);
    assert.doesNotMatch(JSON.stringify(service.readProject('alpha', { historyLimit: 50 })), /fake-token/, given);
  }
  for (const line of [{ url: '', branch: 'main' }, { url: REPO.url, branch: '' }, { url: REPO.url, branch: 'a..b' }, { url: 'not a url', branch: 'main' }]) {
    assert.throws(() => propose(service, line), code(E.invalid), JSON.stringify(line));
  }
  assert.throws(() => propose(service, { url: 'example-org/demo', branch: 'main' }),
    (error) => code(E.invalid)(error) && /full URL/.test(error.message) && /owner\/repo/.test(error.message));
});

test('an invisible or bidi control character is refused in the URL and the user@host:path form alike, and in the branch', () => {
  // The Inbox card drops these when it shows the line: stored, the owner
  // would confirm a line other than the one they saw.
  const classes = {
    'zero-width and direction marks': ['​', '‌', '‍', '‎', '‏'],
    'bidi embeddings and overrides': ['‪', '‫', '‬', '‭', '‮'],
    'word joiner and invisible operators': ['⁠', '⁡', '⁢', '⁣', '⁤'],
    'bidi isolates': ['⁦', '⁧', '⁨', '⁩'],
    'byte order mark': ['﻿'],
    'soft hyphen': ['­'],
    'C0 controls': ['\u0001', '\u001b'],
    'C1 controls': ['\u0085', '\u009b'],
    'other characters the card drops': ['؜', '᠎', '️', '\u{e0041}'],
  };
  const { service, pending } = setup();
  for (const [name, chars] of Object.entries(classes)) {
    for (const char of chars) {
      const label = `${name} U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
      for (const url of [`https://example.com/de${char}mo.git`, `git@example.com:example-org/de${char}mo.git`]) {
        assert.throws(() => stripRepoUrl(url), code(E.invalid), `${label} in ${url.slice(0, 5)}`);
        assert.throws(() => propose(service, { url, branch: 'main' }), code(E.invalid), `${label} in ${url.slice(0, 5)}`);
      }
      assert.throws(() => propose(service, { url: REPO.url, branch: `ma${char}in` }), code(E.invalid), `${label} in the branch`);
    }
  }
  assert.equal(pending(), null, 'nothing was filed');
  for (const [url, branch] of [['https://example.com/example-org/demo.git', 'feat/demo-1'], ['git@example.com:example-org/demo.git', 'feat/demo-2']]) {
    assert.equal(stripRepoUrl(url), url);
    propose(service, { url, branch });
    assert.deepEqual([pending().url, pending().branch], [url, branch]);
  }
});

test('a Unicode space in the branch is refused: the card would show it as a plain space', () => {
  const { service, pending } = setup();
  for (const char of [' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ', '　']) {
    const label = `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')} in the branch`;
    assert.throws(() => propose(service, { url: REPO.url, branch: `ma${char}in` }),
      (error) => code(E.invalid)(error) && /spaces/.test(error.message), label);
  }
  assert.equal(pending(), null, 'nothing was filed');
});

test('a bad url or branch is refused in the plan, before any step: a create with it leaves no project behind', () => {
  for (const [repo, branch] of [['not a url', 'main'], ['example-org/demo', 'main'], [REPO.url, 'a..b']]) {
    assert.throws(() => planProjectWrite('update_project', { project: 'beta', create: true, name: 'Beta', repo, branch }, null), code(E.invalid), repo);
  }
  const { service } = setup();
  const plan = planProjectWrite('update_project', { project: 'beta', create: true, name: 'Beta', repo: REPO.url, branch: 'main' }, null);
  assert.deepEqual(plan.steps.map((step) => step.step), ['create', 'propose_repo']);
  assert.throws(() => service.readProject('beta', { historyLimit: 0 }), code(E.notFound));
});

test('a draft, an archived and a done project take no proposal', () => {
  const draft = setup({ state: 'draft' });
  assert.throws(() => propose(draft.service), code(E.draft));
  const archived = setup();
  archived.service.updateProject(owner, 'alpha', { archived: true });
  assert.throws(() => propose(archived.service), code(E.archived));
  const done = setup();
  done.service.updateProject(owner, 'alpha', { state: 'done' });
  assert.throws(() => propose(done.service), code(E.done));
});

test('a project with only a proposal has no repo for the commit check: verified plans no check', () => {
  const { service } = setup();
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  propose(service);
  const view = service.readProject('alpha', { historyLimit: 0 });
  const plan = planProjectWrite('update_slice', { project: 'alpha', slice: 's1', state: 'verified', commit: COMMIT, check_note: 'ran the tests' }, view);
  assert.equal(plan.verify, null);
});

test('the owner\'s Settings save of the proposed line closes the proposal in the same project.update; another line leaves it waiting', () => {
  const other = setup();
  propose(other.service);
  other.service.updateProject(owner, 'alpha', { repo: { url: REPO.url, branch: 'release' } });
  assert.notEqual(other.pending(), null);

  const same = setup();
  const { proposalId } = propose(same.service);
  same.service.updateProject(owner, 'alpha', { repo: { url: 'git@example.com:example-org/demo.git', branch: 'main' } });
  propose(same.service, { url: 'https://example.com/example-org/demo.git', branch: 'release' });
  const next = same.pending();
  same.service.updateProject(owner, 'alpha', { repo: { url: 'ssh://git@example.com/example-org/demo', branch: 'release' } });
  assert.equal(same.pending(), null);
  const update = same.rows('project.update').at(-1);
  assert.equal(update.after.proposalId, next.proposalId);
  assert.ok(update.after.repo_json);
  assert.notEqual(proposalId, next.proposalId);
});

test('a confirm that changes the target withdraws the waiting verifications, as a Settings save does', () => {
  const { db, service, project, rows } = setup({ repo: REPO });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One', ownerVerifies: true });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: COMMIT }, { commitCheck: check('ok') });
  const { proposalId } = propose(service, { url: REPO.url, branch: 'release' });
  const out = decide(service, proposalId, 'confirm', { drawn: REPO });
  assert.equal(out.verificationsWithdrawn, 1);
  assert.equal(rows('project.update').at(-1).after.verificationsWithdrawn, 1);
  assert.deepEqual(db.prepare('SELECT state FROM project_verifications').all().map((row) => row.state), ['withdrawn']);
});

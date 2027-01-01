import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { migrateReleaseGroups } from '../migrations/0084-project-release-groups.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { releaseMergedState } from './project-release-groups.mjs';
import { externalCheckRepo, externalRecord, isProjectRepo, readExternalEvidence, readExternalRepo } from './project-external-evidence.mjs';

// External evidence: a booking whose commit lives in another repository
// than the project's. It is checked only by a check of that repository's
// branch, stored as unchecked otherwise, and never counts for the
// project's own repository.

const SELF = 'relay-a-instance';
const EXT = 'e'.repeat(39) + '7';
const RELEASE_COMMIT = 'f'.repeat(39) + '5';
const EXT_REPO = 'https://example.com/acme/tool.git';
const AT = '2026-12-01T09:59:00.000Z';
const E = PROJECT_ERRORS;

const owner = { kind: 'person' };
const agent = (conversationId, rights = []) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights, lineage: [] });
const worker = agent('conv-work');
const checker = agent('conv-check');
const planner = agent('conv-plan', ['slices']);
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;
const check = (result, extra = {}) => ({ result, commit: EXT, checkedAt: AT, relayId: SELF, remote: 'origin', ref: 'refs/remotes/origin/main', ...extra });
const external = (extra = {}) => ({ repo: EXT_REPO, branch: 'main', note: 'tests green there', ...extra });

function seeded({ repo = { url: 'https://example.com/demo/alpha.git', branch: 'main' }, ownerVerifies = false } = {}) {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  migrateReleaseGroups(db);
  let n = 0;
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => Date.parse('2026-12-01T10:00:00Z'),
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
  });
  service.createProject(owner, { key: 'alpha', name: 'Alpha', ...(repo ? { repo } : {}) });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One', ownerVerifies });
  service.addReleaseGroup(owner, 'alpha', { key: 'r' });
  service.setReleaseMembers(owner, 'alpha', 'r', { add: { milestones: ['m1'] } });
  service.setSliceState(owner, 'alpha', 's1', { state: 'ready' });
  service.setSliceState(worker, 'alpha', 's1', { state: 'in_progress' });
  return { db, service };
}

const slice = (service) => service.readProject('alpha').milestones[0].slices.find((item) => item.key === 's1');
const row = (db) => db.prepare('SELECT * FROM project_slices WHERE key = ?').get('s1');
const implementExternal = (service, opts = {}) => service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: EXT, branch: 'main', external: external() }, opts);
const verifyExternal = (service, actor = checker, opts = {}, extra = {}) =>
  service.setSliceState(actor, 'alpha', 's1', { state: 'verified', commit: EXT, branch: 'main', checkNote: 'ran its tests', external: external(extra) }, opts);

test('external evidence is booked and shown: implemented unchecked, verified with its own check, no project check', () => {
  const { db, service } = seeded();
  const implemented = implementExternal(service);
  assert.equal(implemented.external, 'unchecked');
  assert.deepEqual(slice(service).implemented.external, { repo: EXT_REPO, branch: 'main', note: 'tests green there', checked: 'unchecked' });
  const verified = verifyExternal(service, checker, { externalCheck: check('ok') });
  assert.deepEqual([verified.state, verified.external], ['verified', 'ok']);
  const view = slice(service);
  assert.equal(view.verified.commit, EXT);
  assert.deepEqual(view.verified.external, {
    repo: EXT_REPO, branch: 'main', note: 'tests green there', checked: 'ok',
    check: { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: AT, relayId: SELF },
  });
  // The project's commit check is untouched: nothing to re-check or watch.
  assert.equal(view.verified.check, undefined);
  assert.deepEqual([row(db).commit_check, row(db).commit_checked_at], ['none', null]);
  assert.equal(view.merged, null, 'an external check never marks the project repo merged');
  assert.equal(releaseMergedState(view), 'merged', 'live in its own repo');
});

test('an external commit never satisfies the project repo check: no fallback, no silent pass', () => {
  const { db, service } = seeded();
  implementExternal(service);
  // Without repo the verify is the project's: an external check does not count, a project check that misses is refused.
  assert.throws(() => service.setSliceState(checker, 'alpha', 's1', { state: 'verified', commit: EXT, checkNote: 'x' }, { externalCheck: check('ok') }), code(E.evidenceRequired));
  assert.throws(() => service.setSliceState(checker, 'alpha', 's1', { state: 'verified', commit: EXT, checkNote: 'x' }, { commitCheck: check('missing', { ref: undefined }) }), code(E.commitCheckFailed));
  assert.equal(row(db).state, 'implemented');
  // With repo a project check that came along is never read: stored unchecked.
  const answer = verifyExternal(service, checker, { commitCheck: check('ok') });
  assert.equal(answer.external, 'unchecked');
  assert.equal(slice(service).verified.external.checked, 'unchecked');
  assert.equal(row(db).commit_check, 'none');
});

test('only a check of the external branch counts; missing or off that branch is refused, anything else is unchecked', () => {
  for (const [label, given, want] of [
    ['another branch', check('ok', { ref: 'refs/remotes/origin/dev' }), 'unchecked'],
    ['pending (no checkout)', check('pending', { reason: 'no_checkout', ref: undefined, remote: undefined }), 'unchecked'],
    ['another relay', check('ok', { relayId: 'relay-b-instance' }), 'unchecked'],
    ['another commit', check('ok', { commit: 'd'.repeat(39) + '1' }), 'unchecked'],
    ['ok on its branch', check('ok'), 'ok'],
  ]) {
    const { service } = seeded();
    implementExternal(service);
    assert.equal(verifyExternal(service, checker, { externalCheck: given }).external, want, label);
  }
  for (const given of [check('missing', { ref: undefined }), check('not_on_target')]) {
    const { db, service } = seeded();
    implementExternal(service);
    assert.throws(() => verifyExternal(service, checker, { externalCheck: given }), code(E.commitCheckFailed));
    assert.equal(row(db).state, 'implemented');
  }
  // A name is never checked, whatever check comes with it.
  const { service } = seeded();
  implementExternal(service);
  assert.equal(verifyExternal(service, checker, { externalCheck: check('ok') }, { repo: 'acme-tool' }).external, 'unchecked');
});

test('release group close accepts a verified external slice, and an external merged mark', () => {
  const { service } = seeded();
  implementExternal(service);
  assert.throws(() => service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT }), code(E.releaseNotDone));
  verifyExternal(service);
  assert.doesNotThrow(() => service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT }));

  const other = seeded();
  implementExternal(other.service);
  const marked = other.service.markMerged(planner, 'alpha', 's1', { commit: EXT, external: external() });
  assert.equal(marked.external, 'unchecked');
  assert.deepEqual([marked.merged.branch, marked.merged.external.repo, marked.merged.check], ['main', EXT_REPO, undefined]);
  assert.doesNotThrow(() => other.service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT }));
});

test('the booking rights stay as they are: plan right to mark merged, the implementer never verifies, owner verifies waits', () => {
  const { service } = seeded();
  implementExternal(service);
  assert.throws(() => service.markMerged(checker, 'alpha', 's1', { commit: EXT, external: external() }), code(E.rightRequired));
  assert.throws(() => verifyExternal(service, worker), code(E.sameSession));

  const held = seeded({ ownerVerifies: true });
  implementExternal(held.service);
  const asked = verifyExternal(held.service, checker, { externalCheck: check('ok') });
  assert.deepEqual([asked.status, asked.external], ['awaiting_owner', 'ok']);
  assert.equal(slice(held.service).state, 'implemented');
  held.service.decideVerification(owner, 'alpha', asked.verificationId, { decision: 'verify' });
  assert.deepEqual([slice(held.service).state, slice(held.service).verified.external.checked], ['verified', 'ok']);
});

test('the owner keeps the last word: books external by hand, without a project repo, and reopens or overrides it', () => {
  const { db, service } = seeded({ repo: null });
  implementExternal(service);
  service.setSliceState(owner, 'alpha', 's1', { state: 'verified', commit: EXT, checkNote: 'seen live', external: external({ note: '' }) });
  assert.deepEqual(slice(service).verified.external, { repo: EXT_REPO, branch: 'main', note: null, checked: 'unchecked' });
  assert.equal(service.markMerged(owner, 'alpha', 's1', { commit: EXT, external: external() }).merged.external.repo, EXT_REPO);
  service.setSliceState(owner, 'alpha', 's1', { state: 'implemented', note: 'not live after all' });
  assert.equal(row(db).verified_json, null);
  service.setSliceState(owner, 'alpha', 's1', { state: 'verified', checkNote: 'checked by hand' });
  assert.equal(slice(service).verified.external, undefined, 'the owner\'s own booking replaces it');
});

test('repo, branch and commit of external evidence are validated', () => {
  const { db, service } = seeded();
  const bad = [
    [{ external: external({ repo: 'file:///home/dev/tool' }) }, E.invalid],
    [{ external: external({ repo: '-oProxyCommand=x' }) }, E.invalid],
    [{ external: external({ repo: 'https://example.com/../tool' }) }, E.invalid],
    [{ external: external({ repo: 'https://dev:secret@example.com/tool.git' }) }, E.invalid],
    [{ external: external({ repo: 'https://example.com/tool.git; rm -rf x' }) }, E.invalid],
    [{ external: external({ repo: `https://example.com/${'x'.repeat(200)}` }) }, E.invalid],
    [{ external: external({ repo: '' }) }, E.invalid],
    [{ external: external({ repo: 42 }) }, E.invalid],
    [{ external: external({ branch: '-main' }) }, E.invalid],
    [{ external: external({ branch: 'a..b' }) }, E.invalid],
    [{ external: external({ note: 'n'.repeat(4_001) }) }, E.invalid],
    [{ commit: undefined, external: external() }, E.evidenceRequired],
    [{ commit: 'abc1234', external: external() }, E.invalid],
  ];
  for (const [input, expected] of bad) {
    assert.throws(() => service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: EXT, ...input }), code(expected), JSON.stringify(input).slice(0, 80));
  }
  assert.throws(() => service.setSliceState(worker, 'alpha', 's1', { state: 'ready', external: external() }), code(E.invalid));
  assert.equal(row(db).state, 'in_progress');
});

test('the repository forms: a URL is checkable, a name never is; only the named branch is a check target', () => {
  assert.deepEqual(readExternalRepo('https://example.com/acme/tool.git'), { repo: 'https://example.com/acme/tool.git', checkable: true });
  assert.deepEqual(readExternalRepo('git@example.com:acme/tool.git'), { repo: 'git@example.com:acme/tool.git', checkable: true });
  assert.deepEqual(readExternalRepo('acme/tool'), { repo: 'acme/tool', checkable: false });
  assert.deepEqual(readExternalRepo('C:/work/tool'), { repo: 'C:/work/tool', checkable: false }, 'a drive path is a name, never checked');
  assert.ok(readExternalRepo('ftp://example.com/tool').error);
  const value = readExternalEvidence(external()).value;
  assert.deepEqual(externalCheckRepo(value), { url: EXT_REPO, branch: 'main' });
  assert.equal(externalCheckRepo({ ...value, branch: null }), null);
  assert.equal(externalCheckRepo(readExternalEvidence(external({ repo: 'acme/tool' })).value), null);
  assert.equal(externalRecord(value, null).record.checked, 'unchecked');
  assert.equal(externalRecord(value, { ...check('ok'), evidence: '' }, Date.parse(AT) - 60 * 60 * 1000).record.checked, 'unchecked', 'a check from the future');
});

// Every spelling of the project's own repository, as a URL or a name.
const OWN_SPELLINGS = [
  'https://example.com/demo/alpha.git', 'https://EXAMPLE.com/demo/alpha', 'ssh://git@example.com/demo/alpha.git',
  'git@example.com:demo/alpha.git', 'https://example.com/Demo/Alpha/', 'alpha', 'demo/alpha', 'Alpha.git',
  // host and path without a scheme, with user info, a port or extra slashes
  'example.com/demo/alpha', 'example.com/demo/alpha.git', 'EXAMPLE.COM/demo//alpha/', 'git@example.com/demo/alpha',
  'example.com:443/demo/alpha', 'ssh://git@example.com:22/demo/alpha.git',
];

test('the project\'s own repository is never external: verified, implemented and merged naming it in any spelling are refused, even with an ok check, and change nothing', () => {
  for (const repo of OWN_SPELLINGS) {
    const { db, service } = seeded();
    service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: EXT, branch: 'main' }, { commitCheck: null });
    const before = row(db);
    assert.throws(() => verifyExternal(service, checker, { externalCheck: check('ok', { ref: 'refs/remotes/origin/feature' }) }, { repo, branch: 'feature' }), code(E.invalid), repo);
    assert.throws(() => service.markMerged(planner, 'alpha', 's1', { commit: EXT, external: external({ repo, branch: 'feature' }) }, { externalCheck: check('ok', { ref: 'refs/remotes/origin/feature' }) }), code(E.invalid), repo);
    assert.deepEqual(row(db), before, repo);
    assert.throws(() => service.setSliceState(owner, 'alpha', 's1', { state: 'verified', commit: EXT, checkNote: 'x', external: external({ repo }) }), code(E.invalid), `the owner too: ${repo}`);
    assert.deepEqual(row(db), before, repo);
  }
  // implemented naming it is refused as well.
  const { db, service } = seeded();
  const before = row(db);
  assert.throws(() => service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: EXT, external: external({ repo: 'git@example.com:demo/alpha.git' }) }), code(E.invalid));
  assert.deepEqual(row(db), before);
  // A neighbour with a like name is another repository.
  assert.equal(service.setSliceState(worker, 'alpha', 's1', { state: 'implemented', commit: EXT, external: external({ repo: 'https://example.com/demo/alpha-tools.git' }) }).external, 'unchecked');
});

test('isProjectRepo: any spelling of the project URL or a tail of its path; never without a project URL, never a neighbour', () => {
  const own = 'https://example.com/demo/alpha.git';
  for (const repo of OWN_SPELLINGS) assert.equal(isProjectRepo(repo, own), true, repo);
  for (const repo of ['https://example.com/demo/alpha-tools.git', 'https://example.org/demo/alpha.git', 'example.org/demo/alpha',
    'example.com/demo/alpha-tools', 'beta', 'demo', 'emo/alpha', 'acme/alpha.js']) {
    assert.equal(isProjectRepo(repo, own), false, repo);
  }
  assert.equal(isProjectRepo('alpha', null), false, 'a project without a repo has nothing to clash with');
  // A project whose repo is a local path: its path's tails are its own too.
  for (const local of ['/home/dev/alpha', 'file:///home/dev/alpha.git']) {
    for (const repo of ['alpha', 'dev/alpha', 'home/dev/alpha', 'file:///home/dev/alpha', 'Alpha.git']) assert.equal(isProjectRepo(repo, local), true, `${local}: ${repo}`);
    for (const repo of ['beta', 'dev', 'https://example.com/dev/alpha-tools']) assert.equal(isProjectRepo(repo, local), false, `${local}: ${repo}`);
  }
});

// The owner's switch (repo_json.externalChecked): verified and merged take
// external evidence only with a passing check; implemented and the owner
// are exempt; a release close counts older unchecked records not merged.

const ALPHA = { url: 'https://example.com/demo/alpha.git', branch: 'main' };
const switchedOn = () => seeded({ repo: { ...ALPHA, externalChecked: true } });
const repoLine = (service) => service.readProject('alpha').project.repo;
const refusal = (fn) => {
  try {
    fn();
  } catch (error) {
    return error instanceof ProjectError ? [error.code, error.message] : [String(error)];
  }
  return null;
};

test('switch on: an agent verify with a name or without a passing check is refused and changes nothing; a passing check goes through', () => {
  const { db, service } = switchedOn();
  assert.equal(implementExternal(service).external, 'unchecked', 'implemented records where the work lives');
  const before = row(db);
  const [nameCode, nameText] = refusal(() => verifyExternal(service, checker, { externalCheck: check('ok') }, { repo: 'acme-tool' }));
  assert.equal(nameCode, E.evidenceRequired);
  assert.match(nameText, /only with a passing check.*name alone can't be checked/);
  for (const opts of [{}, { externalCheck: check('pending', { reason: 'no_checkout', ref: undefined }) }, { externalCheck: check('ok', { ref: 'refs/remotes/origin/dev' }) }, { commitCheck: check('ok') }]) {
    const [urlCode, urlText] = refusal(() => verifyExternal(service, checker, opts));
    assert.equal(urlCode, E.evidenceRequired, JSON.stringify(opts));
    assert.doesNotMatch(urlText, /name alone/);
  }
  assert.deepEqual(row(db), before);
  assert.equal(verifyExternal(service, checker, { externalCheck: check('ok') }).external, 'ok');
});

test('switch on: a paired relay\'s verify is refused the same way, the service decides', () => {
  const { service } = switchedOn();
  implementExternal(service);
  const peer = { kind: 'peer', relayId: 'relay-b-instance', conversationId: 'conv-peer', relayName: 'relay B', calledAs: 'conv-peer', rights: [], lineage: [] };
  assert.equal(refusal(() => verifyExternal(service, peer, {}))?.[0], E.evidenceRequired);
  // Its own relay's check counts, never one it passes off as this relay's.
  assert.equal(refusal(() => verifyExternal(service, peer, { externalCheck: check('ok') }))?.[0], E.evidenceRequired);
  assert.equal(verifyExternal(service, peer, { externalCheck: check('ok', { relayId: 'relay-b-instance' }) }).external, 'ok');
});

test('switch on: markMerged takes the same rule; the owner is exempt from both', () => {
  const { service } = switchedOn();
  implementExternal(service);
  assert.equal(refusal(() => service.markMerged(planner, 'alpha', 's1', { commit: EXT, external: external() }))?.[0], E.evidenceRequired);
  assert.equal(refusal(() => service.markMerged(planner, 'alpha', 's1', { commit: EXT, external: external({ repo: 'acme-tool' }) }, { externalCheck: check('ok') }))?.[0], E.evidenceRequired);
  assert.equal(service.markMerged(planner, 'alpha', 's1', { commit: EXT, external: external() }, { externalCheck: check('ok') }).external, 'ok');

  const own = switchedOn();
  implementExternal(own.service);
  assert.equal(own.service.markMerged(owner, 'alpha', 's1', { commit: EXT, external: external({ repo: 'acme-tool' }) }).external, 'unchecked');
  own.service.setSliceState(owner, 'alpha', 's1', { state: 'verified', commit: EXT, checkNote: 'seen live', external: external({ repo: 'acme-tool' }) });
  assert.equal(slice(own.service).verified.external.checked, 'unchecked');
  assert.doesNotThrow(() => own.service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT }), 'the owner\'s own booking counts');
});

test('switch on: release close refuses records booked before it was on, says why, and the counts agree; an owner mark or a checked re-book lets it close', () => {
  const { service } = seeded();
  implementExternal(service);
  verifyExternal(service);
  const counts = () => service.readProject('alpha').releaseGroups[0].merged;
  assert.equal(counts().merged, 1);
  service.updateProject(owner, 'alpha', { repo: { ...ALPHA, externalChecked: true } });
  assert.deepEqual([counts().merged, service.readProject('alpha').releaseGroups[0].open.map((item) => item.externalUnchecked)], [0, [true]]);
  assert.doesNotMatch(service.readProject('alpha').releaseGroups[0].notesDraft, /\(s1\)/);
  const [closeCode, closeText] = refusal(() => service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT }));
  assert.equal(closeCode, E.releaseNotDone);
  assert.match(closeText, /s1 \(verified, not merged: its external evidence is unchecked\)/);
  // The owner marks it merged by hand: it counts.
  service.markMerged(owner, 'alpha', 's1', { commit: EXT });
  assert.equal(counts().merged, 1);
  assert.doesNotThrow(() => service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT }));

  // Marked merged again with a passing check: it counts too.
  const other = seeded();
  implementExternal(other.service);
  verifyExternal(other.service);
  other.service.updateProject(owner, 'alpha', { repo: { ...ALPHA, externalChecked: true } });
  other.service.markMerged(planner, 'alpha', 's1', { commit: EXT, external: external() }, { externalCheck: check('ok') });
  assert.doesNotThrow(() => other.service.closeRelease(planner, 'alpha', 'r', { commit: RELEASE_COMMIT }));
});

test('switch off: unchecked external evidence counts as before, and an agent may book it', () => {
  const { service } = seeded();
  implementExternal(service);
  assert.equal(verifyExternal(service, checker, {}, { repo: 'acme-tool' }).external, 'unchecked');
  assert.equal(service.readProject('alpha').releaseGroups[0].merged.merged, 1);
  assert.equal(repoLine(service).externalChecked, undefined, 'new projects are off');
});

test('the switch is stored in the repo line: kept only when true, refused when not a boolean, kept by a repo change or an accepted proposal, cleared with the repo', () => {
  const { service } = seeded();
  assert.equal(refusal(() => service.updateProject(owner, 'alpha', { repo: { ...ALPHA, externalChecked: 'yes' } }))?.[0], E.invalid);
  service.updateProject(owner, 'alpha', { repo: { ...ALPHA, externalChecked: false } });
  assert.deepEqual(repoLine(service), ALPHA);
  service.updateProject(owner, 'alpha', { repo: { ...ALPHA, externalChecked: true } });
  assert.deepEqual(repoLine(service), { ...ALPHA, externalChecked: true });
  service.updateProject(owner, 'alpha', { repo: { ...ALPHA, branch: 'trunk' } });
  assert.deepEqual(repoLine(service), { ...ALPHA, branch: 'trunk', externalChecked: true }, 'a change without it keeps it');
  const proposed = service.proposeRepo(planner, 'alpha', { url: 'https://example.com/demo/alpha-next.git', branch: 'main', externalChecked: false });
  service.decideRepoProposal(owner, 'alpha', proposed.proposalId, { decision: 'confirm' });
  assert.deepEqual(repoLine(service), { url: 'https://example.com/demo/alpha-next.git', branch: 'main', externalChecked: true }, 'an agent\'s proposal never turns it off');
  service.updateProject(owner, 'alpha', { repo: null });
  assert.equal(repoLine(service), null);
  service.updateProject(owner, 'alpha', { repo: ALPHA });
  assert.deepEqual(repoLine(service), ALPHA, 'cleared with the repo');
});

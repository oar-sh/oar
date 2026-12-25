import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  REMOTE_RELAY_TOOL_DESCRIPTION,
  REMOTE_RELAY_TOOL_INPUT_SCHEMA,
  validateRemoteRelayToolInput,
} from '../../shared/remote-relay-contract.mjs';
import { REMOTE_RELAY_TOOL_ZOD_SCHEMA } from '../claude-worker/claude-remote-relay-tool.mjs';
import { applySchema } from '../db-schema.mjs';
import { migrateProjects } from '../migrations/0044-projects.mjs';
import { migrateSliceMerged } from '../migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from '../migrations/0053-project-plan-stubs.mjs';
import { migrateSliceTarget } from '../migrations/0079-project-slice-target.mjs';
import { exportOf } from './project-move.mjs';
import { createProjectRecheck } from './project-recheck.mjs';
import { PROJECT_ERRORS as E, ProjectError, createProjectService, normalizeTargetBranch } from './project-service.mjs';
import { checkRefBranch, sliceCheckRepo, sliceTargetBranch } from './project-slice-target.mjs';
import { createProjectVerifier } from './project-verifier.mjs';

const SELF = 'relay-a-instance';
const COMMIT = 'c'.repeat(40);
const REPO = { url: 'https://example.com/demo.git', branch: 'main' };
const SIDE = 'side/keep';
const owner = { kind: 'person' };
const agent = (conversationId, rights = []) => ({
  kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights, lineage: [{ relayId: SELF, conversationId }],
});
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

// ─── The resolution ──────────────────────────────────────────────────────────

test('a slice\'s check repo: the project\'s line with the slice\'s own branch when it names one, else the project\'s', () => {
  assert.deepEqual(sliceCheckRepo(REPO, { target_branch: SIDE }), { url: REPO.url, branch: SIDE });
  assert.deepEqual(sliceCheckRepo(REPO, { targetBranch: SIDE }), { url: REPO.url, branch: SIDE });
  for (const slice of [{}, { target_branch: null }, { targetBranch: '' }, { targetBranch: '  ' }, null]) {
    assert.equal(sliceCheckRepo(REPO, slice), REPO, JSON.stringify(slice));
  }
  assert.equal(sliceCheckRepo(null, { targetBranch: SIDE }), null, 'no project repo: nothing to check');
  assert.equal(sliceTargetBranch({ target_branch: ` ${SIDE} ` }), SIDE);
});

test('normalizeTargetBranch: "" and null clear it; a branch name is kept; anything else is refused by the repo branch rules', () => {
  assert.equal(normalizeTargetBranch(''), null);
  assert.equal(normalizeTargetBranch(null), null);
  assert.equal(normalizeTargetBranch(undefined), null);
  assert.equal(normalizeTargetBranch(` ${SIDE} `), SIDE);
  for (const bad of ['a..b', 'with space', '-x', 'x.lock', 'a\u200bb', 7, {}]) {
    assert.throws(() => normalizeTargetBranch(bad), (error) => code(E.invalid)(error) && error.details.field === 'target_branch', String(bad));
  }
});

// ─── The service ─────────────────────────────────────────────────────────────

function setup() {
  const db = new Database(':memory:');
  migrateProjects(db);
  migrateSliceMerged(db);
  migratePlanStubs(db);
  migrateSliceTarget(db);
  const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
  let n = 0;
  const service = createProjectService({ db, selfRelayId: SELF, now: () => clock.now, randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}` });
  service.createProject(owner, { key: 'alpha', name: 'Alpha', repo: REPO });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One', targetBranch: SIDE });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  const row = (key = 's1') => db.prepare('SELECT * FROM project_slices WHERE key = ?').get(key);
  return { db, service, clock, row };
}

const check = (result, extra = {}) => ({ result, commit: COMMIT, checkedAt: '2026-12-01T09:59:00.000Z', relayId: SELF, ref: `refs/remotes/origin/${SIDE}`, ...extra });

function verified(ctx, key = 's1', ref = `refs/remotes/origin/${SIDE}`) {
  ctx.service.setSliceState(agent('conv-impl'), 'alpha', key, { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-impl'), 'alpha', key, { state: 'implemented', commit: COMMIT });
  // Checked after the project's repo was set: a drift counts only then.
  ctx.clock.now += 60_000;
  ctx.service.setSliceState(agent('conv-check'), 'alpha', key, { state: 'verified', checkNote: 'ran the tests', commit: COMMIT },
    { commitCheck: check('ok', { ref, checkedAt: new Date(ctx.clock.now).toISOString() }) });
}

test('the service keeps a slice\'s target branch: addSlice, editSlice (the slices right), the read and the history', () => {
  const ctx = setup();
  assert.equal(ctx.row('s1').target_branch, SIDE);
  const read = ctx.service.readProject('alpha').milestones[0].slices;
  assert.deepEqual(read.map((slice) => slice.targetBranch), [SIDE, null]);
  assert.throws(() => ctx.service.editSlice(agent('conv-x'), 'alpha', 's2', { targetBranch: SIDE }), code(E.rightRequired));
  assert.equal(ctx.row('s2').target_branch, null);
  const set = ctx.service.editSlice(agent('conv-x', ['slices']), 'alpha', 's2', { targetBranch: SIDE });
  assert.equal(ctx.row('s2').target_branch, SIDE);
  assert.equal(set.version, 2);
  assert.equal(ctx.service.editSlice(agent('conv-x', ['slices']), 'alpha', 's2', { targetBranch: SIDE }).unchanged, true);
  ctx.service.editSlice(owner, 'alpha', 's2', { targetBranch: '' });
  assert.equal(ctx.row('s2').target_branch, null);
  const adds = ctx.db.prepare("SELECT after_json FROM project_history WHERE action = 'slice.add' ORDER BY seq").all().map((r) => JSON.parse(r.after_json).targetBranch);
  assert.deepEqual(adds, [SIDE, undefined], 'a slice added without one keeps the history row it had');
});

test('a verified slice with its own target: the merged mark names its branch, and the drift watch takes a drift on that branch only', () => {
  const ctx = setup();
  verified(ctx);
  assert.equal(JSON.parse(ctx.row().merged_json).branch, SIDE);
  ctx.clock.now += 60_000;
  const later = new Date(ctx.clock.now).toISOString();
  // A drift result on the project's target is not this slice's: nothing changes.
  const before = ctx.row();
  const elsewhere = ctx.service.applyCommitRecheck(agent('conv-check'), 'alpha', 's1',
    { commit: COMMIT, check: { result: 'not_on_target', checkedAt: later, ref: 'refs/remotes/origin/main' } }, { writeId: 'w-1:drift' });
  assert.equal(elsewhere.superseded, true);
  assert.deepEqual(ctx.row(), before);
  const drift = ctx.service.applyCommitRecheck(agent('conv-check'), 'alpha', 's1',
    { commit: COMMIT, check: { result: 'not_on_target', checkedAt: later, ref: `refs/remotes/origin/${SIDE}` } }, { writeId: 'w-2:drift' });
  assert.equal(drift.drift, 'not_on_target');
  assert.equal(JSON.parse(ctx.row().verified_json).drift.ref, `refs/remotes/origin/${SIDE}`);

  // A slice without one: on the project's target, as before.
  verified(ctx, 's2', 'refs/remotes/origin/main');
  assert.equal(JSON.parse(ctx.row('s2').merged_json).branch, 'main');
});

test('markMerged names the slice\'s branch', () => {
  const ctx = setup();
  ctx.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  ctx.service.markMerged(agent('conv-m', ['slices']), 'alpha', 's1', { commit: COMMIT }, { commitCheck: check('ok') });
  assert.equal(JSON.parse(ctx.row().merged_json).branch, SIDE);
});

test('a target change withdraws a verification waiting on the owner: the owner\'s Verify books nothing on the unchecked branch', () => {
  const ctx = setup();
  ctx.service.editSlice(owner, 'alpha', 's1', { ownerVerifies: true });
  ctx.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  ctx.service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: COMMIT }, { commitCheck: check('ok') });
  const [waiting] = ctx.service.pendingVerifications('alpha').verifications;
  assert.ok(waiting, 'the verification waits on the owner');
  ctx.service.editSlice(agent('conv-plan', ['slices']), 'alpha', 's1', { targetBranch: 'other/line' });
  assert.deepEqual(ctx.service.pendingVerifications('alpha').verifications, []);
  const decided = ctx.service.decideVerification(owner, 'alpha', waiting.verificationId, { decision: 'verify' });
  assert.equal(decided.alreadyDecided, true);
  assert.equal(ctx.row().state, 'implemented');
  assert.equal(ctx.row().merged_json, null);
});

test('verified and merged take a check only on the slice\'s branch; one on another branch is refused, naming the slice\'s', () => {
  const ctx = setup();
  for (const key of ['s1', 's2']) {
    ctx.service.setSliceState(agent('conv-impl'), 'alpha', key, { state: 'in_progress' });
    ctx.service.setSliceState(agent('conv-impl'), 'alpha', key, { state: 'implemented', commit: COMMIT });
  }
  const onMain = { ref: 'refs/remotes/origin/main' };
  const verify = (key, extra) => ctx.service.setSliceState(agent('conv-check'), 'alpha', key, { state: 'verified', checkNote: 'ran the tests', commit: COMMIT }, { commitCheck: check(extra.result || 'ok', extra) });
  const wrongBranch = (error) => code(E.evidenceRequired)(error) && /ran against refs\/remotes\/origin\/main, not the slice's target branch side\/keep/.test(error.message);
  assert.throws(() => verify('s1', onMain), wrongBranch, 'an ok on the project\'s branch');
  assert.throws(() => verify('s1', { ...onMain, result: 'not_on_target' }), wrongBranch, 'a not_on_target on the project\'s branch');
  assert.throws(() => verify('s1', { ref: undefined }), (error) => code(E.evidenceRequired)(error) && /another branch/.test(error.message), 'no ref on an own target');
  assert.throws(() => ctx.service.markMerged(agent('conv-m', ['slices']), 'alpha', 's1', { commit: COMMIT }, { commitCheck: check('ok', onMain) }), wrongBranch);
  assert.equal(ctx.row().state, 'implemented');
  assert.equal(ctx.row().merged_json, null);
  // The slice's own branch is taken.
  assert.equal(verify('s1', {}).state, 'verified');
  // The default path: the project's branch, a check without a ref too.
  assert.equal(verify('s2', { ref: undefined }).state, 'verified');
  assert.throws(() => ctx.service.markMerged(agent('conv-m', ['slices']), 'alpha', 's2', { commit: COMMIT }, { commitCheck: check('ok') }),
    (error) => code(E.evidenceRequired)(error) && /not the slice's target branch main/.test(error.message));
});

test('a re-check from before a target change (the old branch) is superseded; one on the new branch is stored', () => {
  const ctx = setup();
  ctx.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', commit: COMMIT });
  ctx.service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: COMMIT },
    { commitCheck: check('pending', { reason: 'ref_missing', ref: undefined }) });
  assert.equal(ctx.row().commit_check, 'pending');
  ctx.service.editSlice(agent('conv-plan', ['slices']), 'alpha', 's1', { targetBranch: 'other/line' });
  const later = '2026-12-01T10:00:30.000Z';
  const before = ctx.row();
  for (const result of ['not_on_target', 'ok']) {
    const old = ctx.service.applyCommitRecheck(agent('conv-check'), 'alpha', 's1', { commit: COMMIT, check: { result, checkedAt: later, ref: `refs/remotes/origin/${SIDE}` } });
    assert.equal(old.superseded, true, result);
  }
  assert.deepEqual(ctx.row(), before);
  const now = ctx.service.applyCommitRecheck(agent('conv-check'), 'alpha', 's1', { commit: COMMIT, check: { result: 'ok', checkedAt: later, ref: 'refs/remotes/origin/other/line' } });
  assert.equal(now.commitCheck, 'ok');
  assert.equal(JSON.parse(ctx.row().merged_json).branch, 'other/line');
});

test('a check counts only on the whole branch name: release/main is not main, side/keep is not keep', () => {
  assert.equal(checkRefBranch({ ref: 'refs/remotes/origin/release/main' }), 'release/main');
  assert.equal(checkRefBranch({ ref: 'refs/remotes/origin/release/main', remote: 'origin' }), 'release/main');
  assert.equal(checkRefBranch({ ref: 'origin/side/keep', remote: 'origin' }), 'side/keep', 'the form without refs/remotes/');
  assert.equal(checkRefBranch({ ref: 'refs/remotes/up/main', remote: 'origin' }), '', 'another remote');
  assert.equal(checkRefBranch({ ref: 'main' }), '');
  const ctx = setup();
  ctx.service.createProject(owner, { key: 'beta', name: 'Beta', repo: { url: 'https://example.com/beta.git', branch: 'release/main' } });
  ctx.service.addMilestone(owner, 'beta', { key: 'm1', title: 'First' });
  ctx.service.addSlice(owner, 'beta', { milestone: 'm1', key: 'b1', title: 'B', targetBranch: 'main' });
  ctx.service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's3', title: 'Three', targetBranch: 'keep' });
  for (const [project, key, tail, own] of [['beta', 'b1', 'release/main', 'main'], ['alpha', 's3', SIDE, 'keep']]) {
    ctx.service.setSliceState(agent('conv-impl'), project, key, { state: 'in_progress' });
    ctx.service.setSliceState(agent('conv-impl'), project, key, { state: 'implemented', commit: COMMIT });
    const on = (branch) => check('ok', { remote: 'origin', ref: `refs/remotes/origin/${branch}` });
    const verify = (branch) => ctx.service.setSliceState(agent('conv-check'), project, key, { state: 'verified', checkNote: 'ran the tests', commit: COMMIT }, { commitCheck: on(branch) });
    assert.throws(() => verify(tail), code(E.evidenceRequired), `${tail} is not ${own}`);
    assert.throws(() => ctx.service.markMerged(agent('conv-m', ['slices']), project, key, { commit: COMMIT }, { commitCheck: on(tail) }), code(E.evidenceRequired));
    assert.equal(ctx.row(key).state, 'implemented');
    assert.equal(ctx.row(key).merged_json, null);
    assert.equal(verify(own).state, 'verified');
    assert.equal(JSON.parse(ctx.row(key).merged_json).branch, own);
  }
});

test('the drift watch takes a drift only on the slice\'s whole branch: after side/keep → keep, a drift on side/keep is not this slice\'s', () => {
  const ctx = setup();
  verified(ctx);
  ctx.service.editSlice(owner, 'alpha', 's1', { targetBranch: 'keep' });
  ctx.clock.now += 60_000;
  const before = JSON.parse(ctx.row().verified_json);
  const answer = ctx.service.applyCommitRecheck(agent('conv-check'), 'alpha', 's1',
    { commit: COMMIT, check: { result: 'not_on_target', checkedAt: new Date(ctx.clock.now).toISOString(), remote: 'origin', ref: `refs/remotes/origin/${SIDE}` } }, { writeId: 'w-3:drift' });
  assert.equal(answer.superseded, true);
  assert.equal(answer.drift, undefined);
  assert.deepEqual(JSON.parse(ctx.row().verified_json), before);
});

// ─── The checks: verifier, re-check, drift body ──────────────────────────────

test('checkForVerify runs the checker on the slice\'s branch when given one, on the project\'s otherwise', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const at = '2026-12-01T08:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, runtime_workspace_root_path) VALUES ('c-1', 'c', ?, ?, '/home/dev/checkout')`).run(at, at);
  const calls = [];
  const checker = { async checkCommit(input) { calls.push(input); return { result: 'ok', ref: `refs/remotes/origin/${input.repo.branch}`, checkedAt: at }; } };
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, checker });
  const own = await verifier.checkForVerify({ conversationId: 'c-1', repo: REPO, targetBranch: SIDE, commit: COMMIT });
  assert.deepEqual(calls[0].repo, { url: REPO.url, branch: SIDE });
  assert.match(own.evidence, /on origin\/side\/keep/);
  await verifier.checkForVerify({ conversationId: 'c-1', repo: REPO, commit: COMMIT });
  assert.equal(calls[1].repo, REPO);
  await verifier.checkForVerify({ conversationId: 'c-1', repo: REPO, targetBranch: null, commit: COMMIT, refProof: true });
  assert.deepEqual([calls[2].repo, calls[2].refProof], [REPO, true]);
});

test('a pending verify\'s re-check job keeps the slice\'s branch and runs on it; a slice without one keeps the job as before', async () => {
  const jobs = [];
  const calls = [];
  const parts = {
    selfRelayId: () => SELF,
    verifier: () => ({
      verifierContext: (id) => ({ conversationId: id }),
      checkForVerify: async (input) => { calls.push(input); return { result: 'pending', reason: 'ref_missing', checkedAt: '2026-12-01T10:00:00.000Z' }; },
    }),
  };
  const outbox = { available: () => true, addRecheck: (job) => jobs.push(job), setRechecker() {} };
  let n = 0;
  const recheck = createProjectRecheck({ parts, outbox, randomUUID: () => `u-${++n}`, logger: { log() {}, warn() {} } });
  const note = (extra) => recheck.noteVerified({
    home: SELF, projectId: 'prj_a', sliceId: 'slc_a', repo: REPO, conversationId: 'c-1',
    commitCheck: { result: 'pending', reason: 'ref_missing', commit: COMMIT }, answer: { done: [{ step: 'state', state: 'verified' }] }, ...extra,
  });
  note({ targetBranch: SIDE });
  note({});
  assert.deepEqual(jobs.map((job) => job.body), [
    { commit: COMMIT, repo: REPO, targetBranch: SIDE, conversationId: 'c-1' },
    { commit: COMMIT, repo: REPO, conversationId: 'c-1' },
  ]);
  for (const job of jobs) await recheck.run({ body_json: JSON.stringify(job.body) });
  assert.deepEqual(calls.map((call) => [call.repo, call.targetBranch]), [[REPO, SIDE], [REPO, null]]);
});

// ─── The tool's contract and schema ──────────────────────────────────────────

test('relay_tool takes target_branch on update_slice (text, "" or null to clear) and on slices.add items; the schemas and description list it', () => {
  const base = { action: 'update_slice', project: 'garden', slice: 's1' };
  const set = validateRemoteRelayToolInput({ ...base, target_branch: ` ${SIDE} ` });
  assert.equal(set.ok, true, set.error);
  assert.deepEqual(set.args, { project: 'garden', slice: 's1', target_branch: SIDE });
  assert.equal(set.ignored, undefined);
  for (const clear of ['', null]) {
    const cleared = validateRemoteRelayToolInput({ ...base, target_branch: clear });
    assert.equal(cleared.ok, true, cleared.error);
    assert.equal(cleared.args.target_branch, '', JSON.stringify(clear));
  }
  const wrong = validateRemoteRelayToolInput({ ...base, target_branch: 3 });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /target_branch must be text/);
  const withState = validateRemoteRelayToolInput({ ...base, target_branch: SIDE, state: 'verified', check_note: 'x', commit: COMMIT });
  assert.equal(withState.ok, true, withState.error);
  const added = validateRemoteRelayToolInput({ action: 'update_project', project: 'garden', slices: { add: [{ milestone: 'm1', key: 's9', title: 'Hedge', target_branch: SIDE }] } });
  assert.equal(added.ok, true, added.error);
  assert.equal(added.args.slices.add[0].target_branch, SIDE);
  assert.equal(added.ignoredInside, undefined);

  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.target_branch.type, 'string');
  assert.match(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.target_branch.description, /instead of the project's target branch/);
  assert.equal(REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.slices.properties.add.items.properties.target_branch.type, 'string');
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION, /target_branch \(right to plan; "" or null clears it\)/);
  const zod = REMOTE_RELAY_TOOL_ZOD_SCHEMA.safeParse({ action: 'update_slice', relay: 'this', project: 'p', slice: 's', target_branch: null });
  assert.equal(zod.success, true);
  assert.equal(REMOTE_RELAY_TOOL_ZOD_SCHEMA.safeParse({ action: 'update_slice', relay: 'this', target_branch: 4 }).success, false);
});

test('a project move carries a slice\'s target branch', () => {
  const ctx = setup();
  const rows = {
    project: ctx.db.prepare('SELECT * FROM projects').get(),
    milestones: ctx.db.prepare('SELECT * FROM project_milestones').all(),
    slices: ctx.db.prepare('SELECT * FROM project_slices ORDER BY key').all(),
    links: [], groups: [], history: [], writeResults: [], verifications: [],
  };
  assert.deepEqual(exportOf(rows, SELF).slices.map((slice) => slice.target_branch), [SIDE, null]);
});

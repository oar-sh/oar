import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createProjectParts } from './project-tool.mjs';
import { readAction } from './project-peer.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { createProjectCommitPendingCard } from './project-commit-pending-card.mjs';
import { createProjectOwnerOps } from './project-owner-ops.mjs';
import { pageHistoryRow } from './project-page.mjs';
import { COMMIT_PENDING_AFTER_MS, warningsOf } from './project-warnings.mjs';
import { WARNING_DISMISS_ACTIONS, dismissalsFrom, isWarningDismissed, sliceWarningCommit } from './project-warning-dismiss.mjs';

// The owner's dismissal of a commit-check warning: one kind on one commit.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const SELF = 'relay-fixture-home';
const quiet = { log() {}, warn() {} };
const owner = { kind: 'person' };
const agent = (conversationId) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'home', calledAs: conversationId, rights: ['slices', 'milestones', 'projects'], lineage: [] });
const iso = (ms) => new Date(ms).toISOString();
const COMMIT = 'c'.repeat(40);
const COMMIT_TWO = 'd'.repeat(40);

// ─── Pure ────────────────────────────────────────────────────────────────────

const dismissRow = (sliceId, kind, commit, at = iso(T0)) => ({ action: WARNING_DISMISS_ACTIONS.dismiss, at, actor_json: '{"kind":"person"}', slice_id: sliceId, before_json: null, after_json: JSON.stringify({ kind, commit, mode: 'dismissed', note: 'other repo' }) });
const undoRow = (sliceId, kind) => ({ action: WARNING_DISMISS_ACTIONS.undo, at: iso(T0), actor_json: '{"kind":"person"}', slice_id: sliceId, before_json: JSON.stringify({ kind }), after_json: null });

function view(slices) {
  return {
    project: { id: 'prj_1', key: 'walnut', state: 'active', repo: { url: 'https://example.com/demo.git', branch: 'main' }, staleDays: 3 },
    milestones: [{ id: 'mil_1', key: 'm1', slices: slices.map((slice, i) => ({ id: `slc_${i + 1}`, key: `s${i + 1}`, dependsOn: [], ...slice })) }],
  };
}
const verified = (result, commit = COMMIT) => ({ state: 'verified', commitCheck: result, verified: { at: iso(T0), commit, check: { result, checkedAt: iso(T0) } } });
const kinds = (result) => result.all.map((w) => `${w.kind}:${w.sliceKey || ''}`);

test('dismissalsFrom: the newest row per slice and kind counts; an undo takes it back; a later dismiss counts again', () => {
  assert.deepEqual([...dismissalsFrom([dismissRow('slc_1', 'commit_check', COMMIT)]).get('slc_1').keys()], ['commit_check']);
  assert.equal(dismissalsFrom([dismissRow('slc_1', 'commit_check', COMMIT), undoRow('slc_1', 'commit_check')]).get('slc_1').size, 0);
  assert.equal(dismissalsFrom([dismissRow('slc_1', 'commit_check', COMMIT), undoRow('slc_1', 'commit_check'), dismissRow('slc_1', 'commit_check', COMMIT)]).get('slc_1').size, 1);
  // Not a commit-check kind: ignored.
  assert.equal(dismissalsFrom([dismissRow('slc_1', 'stale_in_progress', COMMIT)]).get('slc_1'), undefined);
  assert.equal(sliceWarningCommit({ state: 'implemented', implemented: { commit: COMMIT.toUpperCase() } }), COMMIT);
  assert.equal(sliceWarningCommit({ state: 'in_progress', verified: { commit: COMMIT } }), '');
});

test('warningsOf leaves out a dismissed kind on the same commit only: another kind, or a new commit, raises it again', () => {
  const dismissals = dismissalsFrom([dismissRow('slc_1', 'commit_check', COMMIT)]);
  const same = view([verified('missing')]);
  assert.deepEqual(kinds(warningsOf({ view: same, now: T0 })), ['commit_check:s1'], 'without the dismissal');
  const gone = warningsOf({ view: same, activity: { dismissals }, now: T0 });
  assert.deepEqual(kinds(gone), []);
  assert.equal(gone.count, 0);
  assert.deepEqual(gone.dismissed.get('slc_1').map((d) => [d.kind, d.commit, d.mode, d.note]), [['commit_check', COMMIT, 'dismissed', 'other repo']]);
  // A new commit on the slice: the dismissal no longer covers it.
  const moved = warningsOf({ view: view([verified('missing', COMMIT_TWO)]), activity: { dismissals }, now: T0 });
  assert.deepEqual(kinds(moved), ['commit_check:s1']);
  assert.equal(moved.dismissed.size, 0);
  // Another kind on the same commit: commit_pending after two hours.
  const pending = view([{ ...verified('pending'), commitCheck: 'pending' }]);
  assert.deepEqual(kinds(warningsOf({ view: pending, activity: { dismissals }, now: T0 + COMMIT_PENDING_AFTER_MS })), ['commit_pending:s1']);
  // commit_drift is its own kind as well.
  const drifted = view([{ ...verified('ok'), verified: { at: iso(T0), commit: COMMIT, check: { result: 'ok' }, drift: { result: 'missing', checkedAt: iso(T0) } } }]);
  assert.deepEqual(kinds(warningsOf({ view: drifted, activity: { dismissals }, now: T0 })), ['commit_drift:s1']);
  assert.deepEqual(kinds(warningsOf({ view: drifted, activity: { dismissals: dismissalsFrom([dismissRow('slc_1', 'commit_drift', COMMIT)]) }, now: T0 })), []);
  assert.equal(isWarningDismissed(dismissals, { id: 'slc_1', state: 'verified', verified: { commit: COMMIT } }, 'commit_pending'), false);
});

// ─── On the relay ────────────────────────────────────────────────────────────

function relay() {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { now: T0 };
  const events = [];
  const relayEvents = { useProjects() {}, recordProjectChanged: (detail) => { events.push(detail); return 1; } };
  const parts = createProjectParts({ db, selfRelayId: () => SELF, relayEvents, now: () => clock.now, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut' });
  service.addMilestone(owner, 'walnut', { key: 'm1', title: 'First' });
  const projectId = service.readProject('walnut', { historyLimit: 0 }).project.id;
  db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify({ url: 'https://example.com/demo.git', branch: 'main' }), projectId);
  const told = () => events.filter((event) => event.change === 'warning').map((event) => `${event.warning}:${event.sliceKey}`);
  return { db, clock, events, parts, service, projectId, told };
}

// A verified slice whose check stays pending: the commit is in another repository.
const remoteMismatch = (ctx, commit) => ({ result: 'pending', reason: 'remote_mismatch', commit, checkedAt: iso(ctx.clock.now), relayId: SELF });
function verifiedPending(ctx, key, commit = COMMIT, { add = true } = {}) {
  if (add) ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key });
  ctx.service.setSliceState(agent('conv-worker'), 'walnut', key, { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-worker'), 'walnut', key, { state: 'implemented', commit });
  return ctx.service.setSliceState(agent('conv-check'), 'walnut', key, { state: 'verified', checkNote: 'ran the tests', commit }, { commitCheck: remoteMismatch(ctx, commit) });
}
const pendingItems = (ctx) => createProjectCommitPendingCard({ parts: ctx.parts, now: () => ctx.clock.now }).items();

test('a dismissed commit_pending leaves the read, the count, the Inbox and the told set; a new commit raises and tells it again', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  w.evaluate(ctx.projectId);
  verifiedPending(ctx, 'ext');
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS;
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.kind), ['commit_pending']);
  assert.deepEqual(ctx.told(), ['commit_pending:ext']);
  assert.equal(pendingItems(ctx).length, 1, 'the Inbox lists it');

  const answer = ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', note: 'its commit is in another repository', commit: COMMIT });
  assert.deepEqual(answer.dismissal, { kind: 'commit_pending', commit: COMMIT, mode: 'dismissed', note: 'its commit is in another repository' });
  assert.equal(w.evaluate(ctx.projectId).count, 0);
  assert.equal(w.countOf(ctx.projectId), 0);
  assert.deepEqual(pendingItems(ctx), [], 'gone from the Inbox');
  const read = readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings: w });
  assert.deepEqual(read.warnings, []);
  const [slice] = read.milestones[0].slices;
  assert.equal('warnings' in slice, false);
  assert.deepEqual(slice.dismissedWarnings.map(({ kind, commit, mode, note, by }) => ({ kind, commit, mode, note, by: by.kind })),
    [{ kind: 'commit_pending', commit: COMMIT, mode: 'dismissed', note: 'its commit is in another repository', by: 'person' }]);
  assert.equal(readAction(ctx.service, 'read_project', { project: 'walnut', slice: 'ext' }, { warnings: w }).slice.dismissedWarnings[0].kind, 'commit_pending');
  // The history keeps it.
  assert.ok(ctx.service.readProject('walnut').history.some((row) => row.action === WARNING_DISMISS_ACTIONS.dismiss && row.after.commit === COMMIT));

  // Past the hold-down, still dismissed: nothing told.
  ctx.clock.now += 2 * HOUR;
  w.evaluate(ctx.projectId);
  assert.deepEqual(ctx.told(), ['commit_pending:ext']);

  // Reopened, implemented and verified again on a new commit: raised and told again.
  ctx.service.setSliceState(owner, 'walnut', 'ext', { state: 'in_progress', note: 'redo' });
  verifiedPending(ctx, 'ext', COMMIT_TWO, { add: false });
  ctx.clock.now += COMMIT_PENDING_AFTER_MS;
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.kind), ['commit_pending']);
  assert.deepEqual(ctx.told(), ['commit_pending:ext', 'commit_pending:ext']);
  assert.equal(pendingItems(ctx).length, 1);
  assert.equal('dismissedWarnings' in readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings: w }).milestones[0].slices[0], false);
});

test('a dismissal covers its kind only: commit_check dismissed, the commit_pending it turns into raises again', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  w.evaluate(ctx.projectId);
  verifiedPending(ctx, 'ext');
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.kind), ['commit_check']);
  ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_check', mode: 'confirmed', note: 'checked by hand', commit: COMMIT });
  assert.equal(w.evaluate(ctx.projectId).count, 0);
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS;
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.kind), ['commit_pending']);
  assert.deepEqual(ctx.told(), ['commit_pending:ext']);
});

test('Undo brings the warning back; only the owner dismisses or undoes; bad input is refused', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  verifiedPending(ctx, 'ext');
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS;
  const refused = (fn, code, field) => assert.throws(fn, (error) => error.code === code && (!field || error.details?.field === field));
  refused(() => ctx.service.dismissWarning(agent('conv-check'), 'walnut', 'ext', { kind: 'commit_pending', note: 'n', commit: COMMIT }), E.ownerOnly);
  refused(() => ctx.service.dismissWarning(agent('conv-check'), 'walnut', 'ext', { kind: 'commit_pending', commit: COMMIT, undo: true }), E.ownerOnly);
  refused(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'stale_in_progress', note: 'n', commit: COMMIT }), E.invalid, 'kind');
  refused(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', note: ' ', commit: COMMIT }), E.invalid, 'note');
  refused(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', note: 'x'.repeat(501), commit: COMMIT }), E.invalid, 'note');
  refused(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', mode: 'ignored', note: 'n', commit: COMMIT }), E.invalid, 'mode');
  refused(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', commit: COMMIT, undo: true }), E.invalid, 'kind');
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key: 'plain', title: 'plain' });
  refused(() => ctx.service.dismissWarning(owner, 'walnut', 'plain', { kind: 'commit_check', note: 'n', commit: COMMIT }), E.invalid, 'kind');
  assert.equal(w.evaluate(ctx.projectId).count, 1, 'nothing was written');

  ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', note: 'other repo', commit: COMMIT });
  assert.equal(w.evaluate(ctx.projectId).count, 0);
  const undone = ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', commit: COMMIT, undo: true });
  assert.equal(undone.undone, true);
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.kind), ['commit_pending']);
  const rows = ctx.service.readProject('walnut').history.filter((row) => row.action.startsWith('slice.warning_'));
  assert.deepEqual(rows.map((row) => row.action).sort(), [WARNING_DISMISS_ACTIONS.dismiss, WARNING_DISMISS_ACTIONS.undo].sort());
  assert.equal(rows.find((row) => row.action === WARNING_DISMISS_ACTIONS.undo).before.note, 'other repo');
});

test('dismiss and undo name the commit the owner saw: none is refused, another one now is a conflict; both write nothing; the same one (any case) holds', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  verifiedPending(ctx, 'ext');
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS;
  const seenBefore = 'b'.repeat(40);
  const writes = () => ctx.service.readProject('walnut').history.filter((row) => row.action.startsWith('slice.warning_')).map((row) => row.action);
  const missing = (error) => error.code === E.invalid && error.details?.field === 'commit' && /commit is required/.test(error.message);
  const stale = (error) => error.code === E.conflict && error.details?.commit === COMMIT;
  for (const commit of [undefined, '', '  ']) {
    assert.throws(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', note: 'other repo', commit }), missing);
  }
  assert.throws(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', note: 'other repo', commit: seenBefore }), stale);
  assert.equal(w.evaluate(ctx.projectId).count, 1, 'nothing was written');
  assert.deepEqual(writes(), []);
  const answer = ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', note: 'other repo', commit: COMMIT.toUpperCase() });
  assert.equal(answer.dismissal.commit, COMMIT);
  assert.equal(w.evaluate(ctx.projectId).count, 0);

  // Undo the same way: no commit, or another one, leaves the dismissal standing.
  for (const commit of [undefined, '']) {
    assert.throws(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', commit, undo: true }), missing);
  }
  assert.throws(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', commit: seenBefore, undo: true }), stale);
  assert.deepEqual(writes(), [WARNING_DISMISS_ACTIONS.dismiss]);
  assert.equal(w.evaluate(ctx.projectId).count, 0, 'still dismissed');
  assert.equal(ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_pending', commit: COMMIT.toUpperCase(), undo: true }).undone, true);
  assert.equal(w.evaluate(ctx.projectId).count, 1);
});

test('an undo after the slice moved to a new commit is a conflict: the old dismissal no longer shows there', () => {
  const ctx = relay();
  verifiedPending(ctx, 'ext');
  ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_check', note: 'other repo', commit: COMMIT });
  ctx.service.setSliceState(owner, 'walnut', 'ext', { state: 'in_progress', note: 'redo' });
  verifiedPending(ctx, 'ext', COMMIT_TWO, { add: false });
  const stale = (error) => error.code === E.conflict && error.details?.commit === COMMIT_TWO;
  assert.throws(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_check', commit: COMMIT, undo: true }), stale, 'the commit the page showed is gone');
  assert.throws(() => ctx.service.dismissWarning(owner, 'walnut', 'ext', { kind: 'commit_check', commit: COMMIT_TWO, undo: true }), stale, 'the dismissal is of the old commit');
  assert.equal(ctx.service.readProject('walnut').history.filter((row) => row.action === WARNING_DISMISS_ACTIONS.undo).length, 0);
});

test('the page\'s history row of a dismissal keeps its kind, mode and the owner\'s note', () => {
  const row = (actor) => pageHistoryRow({ seq: 3, at: iso(T0), actor, action: WARNING_DISMISS_ACTIONS.dismiss, sliceId: 'slc_1', before: null, after: { kind: 'commit_pending', commit: COMMIT, mode: 'confirmed', note: 'checked by hand' } }, SELF);
  assert.deepEqual(row({ kind: 'person', relayId: SELF }).after, { kind: 'commit_pending', commit: true, mode: 'confirmed', note: 'checked by hand' });
});

test('the owner op: as the person it dismisses; an agent actor is refused PROJECT_OWNER_ONLY; undo must be a boolean; commit is required (400) and must be the slice\'s (409)', async () => {
  const ctx = relay();
  verifiedPending(ctx, 'ext');
  const ops = createProjectOwnerOps({ parts: ctx.parts, logger: quiet });
  const agentRun = await ops.run('slice.warning_dismiss', agent('conv-check'), 'walnut', { sliceId: 'ext' }, { kind: 'commit_check', note: 'n', commit: COMMIT });
  assert.equal(agentRun.body.code, E.ownerOnly);
  const bad = await ops.run('slice.warning_dismiss', owner, 'walnut', { sliceId: 'ext' }, { kind: 'commit_check', commit: COMMIT, undo: 'yes' });
  assert.equal(bad.status, 400);
  for (const body of [{ kind: 'commit_check', note: 'other repo' }, { kind: 'commit_check', undo: true }]) {
    const none = await ops.run('slice.warning_dismiss', owner, 'walnut', { sliceId: 'ext' }, body);
    assert.deepEqual([none.status, none.body.code, none.body.field ?? none.body.details?.field], [400, E.invalid, 'commit']);
  }
  const old = await ops.run('slice.warning_dismiss', owner, 'walnut', { sliceId: 'ext' }, { kind: 'commit_check', note: 'other repo', commit: COMMIT_TWO });
  assert.deepEqual([old.status, old.body.code], [409, E.conflict]);
  const ok = await ops.run('slice.warning_dismiss', owner, 'walnut', { sliceId: 'ext' }, { kind: 'commit_check', note: 'other repo', commit: COMMIT });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.dismissal.commit, COMMIT);
  const undo = await ops.run('slice.warning_dismiss', owner, 'walnut', { sliceId: 'ext' }, { kind: 'commit_check', commit: COMMIT, undo: true });
  assert.equal(undo.body.undone, true);
});

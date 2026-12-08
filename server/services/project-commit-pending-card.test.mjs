import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { INBOX_REMOTE_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { createProjectParts } from './project-tool.mjs';
import { COMMIT_PENDING_AFTER_MS } from './project-warnings.mjs';
import { PROJECT_OUTBOX_LIMITS } from './project-outbox.mjs';
import {
  CHECK_AGAIN_OFF,
  COMMIT_PENDING_KIND,
  COMMIT_PENDING_SLICES_MAX,
  checkAgainOff,
  commitPendingItem,
} from './project-commit-pending-card.mjs';

// The owner's Inbox item of verified slices whose commit check stays
// pending: one per project, there while the warning commit_pending is,
// newest first, with why Check again is off; a paired relay's view of it.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const SELF = 'relay-fixture-home';
const COMMIT = 'c'.repeat(40);
const quiet = { log() {}, warn() {} };
const owner = { kind: 'person' };
const agent = (conversationId) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'home', calledAs: conversationId, rights: ['slices', 'milestones', 'projects'], lineage: [] });
const iso = (ms) => new Date(ms).toISOString();

function relay() {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { now: T0 };
  const pushed = [];
  const relayEvents = { useProjects() {}, recordProjectChanged: () => 1 };
  const parts = createProjectParts({ db, selfRelayId: () => SELF, relayEvents, emit: (event) => pushed.push(event), now: () => clock.now, logger: quiet });
  const service = parts.service();
  const project = (key, name) => {
    service.createProject(owner, { key, name });
    service.addMilestone(owner, key, { key: 'm1', title: 'First' });
    const id = service.readProject(key, { historyLimit: 0 }).project.id;
    db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify({ url: 'https://example.com/demo.git', branch: 'main' }), id);
    return id;
  };
  const verified = (projectKey, key, check = {}) => {
    service.addSlice(owner, projectKey, { milestone: 'm1', key, title: `Title ${key}` });
    service.setSliceState(agent('conv-worker'), projectKey, key, { state: 'in_progress' });
    service.setSliceState(agent('conv-worker'), projectKey, key, { state: 'implemented', commit: COMMIT });
    return service.setSliceState(agent('conv-check'), projectKey, key, { state: 'verified', checkNote: 'ran the tests', commit: COMMIT }, {
      commitCheck: { result: 'pending', reason: 'ref_missing', commit: COMMIT, checkedAt: iso(clock.now), relayId: SELF, ref: 'refs/remotes/origin/main', ...check },
    });
  };
  // The warnings' sweep, as it runs every 10 minutes (between, a read takes its last minute's view).
  const sweep = () => {
    for (const row of service.listProjects().projects) parts.warnings().evaluate(row.id);
  };
  const card = parts.commitPendingCard();
  return { db, clock, pushed, parts, service, project, verified, card, items: (options) => { sweep(); return card.items(options); } };
}

test('one item per project once a pending check is 2 hours old; it lists the slices and goes when the check is ok', () => {
  const ctx = relay();
  const walnutId = ctx.project('walnut', 'Walnut');
  const { sliceId } = ctx.verified('walnut', 'parser');
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS - 1;
  assert.deepEqual(ctx.items(), [], 'under 2 hours: the quiet commit_check, no item');
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS;
  const [item] = ctx.items();
  assert.deepEqual(item, {
    id: `${COMMIT_PENDING_KIND}:${walnutId}`,
    kind: COMMIT_PENDING_KIND,
    status: 'pending',
    question: 'Commit check still pending on 1 verified slice',
    projectKey: 'walnut',
    projectName: 'Walnut',
    projectId: walnutId,
    slices: [{
      sliceKey: 'parser', sliceTitle: 'Title parser', since: iso(T0 + COMMIT_PENDING_AFTER_MS), reason: 'ref_missing',
      sliceId, version: item.slices[0].version, commit: COMMIT, checkAgain: { off: null },
    }],
    more: 0,
    createdAt: iso(T0 + COMMIT_PENDING_AFTER_MS),
  });
  assert.ok(Number.isInteger(item.slices[0].version));
  assert.deepEqual(ctx.items({ forRemote: true }), [{
    id: `${COMMIT_PENDING_KIND}:${walnutId}`,
    kind: COMMIT_PENDING_KIND,
    status: 'pending',
    question: 'Commit check still pending on 1 verified slice',
    projectKey: 'walnut',
    projectName: 'Walnut',
    slices: [{ sliceKey: 'parser', sliceTitle: 'Title parser', since: iso(T0 + COMMIT_PENDING_AFTER_MS) }],
    more: 0,
    createdAt: iso(T0 + COMMIT_PENDING_AFTER_MS),
  }], 'a paired relay: no ids, no commit, no reason, nothing that acts');

  // An agent's verified again with an ok: stored, and the item is gone.
  ctx.service.setSliceState(agent('conv-again'), 'walnut', 'parser', { state: 'verified', commit: COMMIT }, {
    commitCheck: { result: 'ok', commit: COMMIT, checkedAt: iso(ctx.clock.now), relayId: SELF, ref: 'refs/remotes/origin/main' },
  });
  assert.deepEqual(ctx.items(), []);
});

test('a slice that joins brings the item up again: createdAt is the newest since; slices beyond the limit are counted', () => {
  const ctx = relay();
  ctx.project('walnut', 'Walnut');
  ctx.verified('walnut', 's-old');
  ctx.clock.now = T0 + HOUR;
  ctx.verified('walnut', 's-new');
  ctx.clock.now = T0 + HOUR + COMMIT_PENDING_AFTER_MS;
  const [item] = ctx.items();
  assert.equal(item.question, 'Commit check still pending on 2 verified slices');
  assert.deepEqual(item.slices.map((slice) => slice.sliceKey), ['s-new', 's-old'], 'newest first');
  assert.equal(item.createdAt, iso(T0 + HOUR + COMMIT_PENDING_AFTER_MS));

  for (let i = 0; i < COMMIT_PENDING_SLICES_MAX; i += 1) ctx.verified('walnut', `bulk-${i}`);
  ctx.clock.now += COMMIT_PENDING_AFTER_MS;
  const [full] = ctx.items();
  assert.equal(full.slices.length, COMMIT_PENDING_SLICES_MAX);
  assert.equal(full.more, 2);
  assert.equal(full.question, `Commit check still pending on ${COMMIT_PENDING_SLICES_MAX + 2} verified slices`);
});

test('projects are separate items, newest first; a reopened slice leaves its project\'s item', () => {
  const ctx = relay();
  const walnutId = ctx.project('walnut', 'Walnut');
  const hazelId = ctx.project('hazel', 'Hazel');
  ctx.verified('walnut', 'parser');
  ctx.clock.now = T0 + HOUR;
  const hazel = ctx.verified('hazel', 'lexer');
  ctx.clock.now = T0 + HOUR + COMMIT_PENDING_AFTER_MS;
  assert.deepEqual(ctx.items().map((item) => item.projectId), [hazelId, walnutId]);
  // The owner's Reopen (project-routes.mjs) is this write.
  ctx.service.setSliceState(owner, 'hazel', 'lexer', { state: 'in_progress', note: 'the commit is not on main' }, { version: hazel.version });
  assert.deepEqual(ctx.items().map((item) => item.projectId), [walnutId]);
});

test('Check again is off, with why, once the re-check ran its week, when the checker had no checkout, or no relay is named', () => {
  const now = T0 + 3 * HOUR;
  const slice = (check, at = iso(T0)) => ({ verified: { at, check: { result: 'pending', relayId: SELF, ...check } } });
  assert.equal(checkAgainOff(slice({ reason: 'ref_missing' }), { now }), null);
  assert.equal(checkAgainOff(slice({ reason: 'no_checkout' }), { now }), 'no_checkout');
  assert.equal(checkAgainOff(slice({ reason: 'ref_missing', relayId: '' }), { now }), 'no_relay');
  assert.equal(checkAgainOff(slice({ reason: 'ref_missing' }), { now: T0 + PROJECT_OUTBOX_LIMITS.recheckKeepMs - 1 }), null);
  assert.equal(checkAgainOff(slice({ reason: 'ref_missing' }), { now: T0 + PROJECT_OUTBOX_LIMITS.recheckKeepMs }), 'expired');

  const ctx = relay();
  ctx.project('walnut', 'Walnut');
  ctx.verified('walnut', 'nocheckout', { reason: 'no_checkout' });
  ctx.verified('walnut', 'plain');
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS;
  const byKey = Object.fromEntries(ctx.items()[0].slices.map((entry) => [entry.sliceKey, entry.checkAgain]));
  assert.deepEqual(byKey.nocheckout, { off: 'no_checkout', text: CHECK_AGAIN_OFF.no_checkout });
  assert.deepEqual(byKey.plain, { off: null });
  ctx.clock.now = T0 + PROJECT_OUTBOX_LIMITS.recheckKeepMs;
  const late = Object.fromEntries(ctx.items()[0].slices.map((entry) => [entry.sliceKey, entry.checkAgain.off]));
  assert.equal(late.plain, 'expired', 'past its week: Reopen stays the way out');
});

test('the item is the warnings\' view: none for a repo-less project or an archived one; a project with no commit_pending gives null', () => {
  assert.equal(commitPendingItem({ project: { id: 'prj_x', key: 'x' }, milestones: [{ slices: [{ id: 'slc_1', key: 'a', warnings: [{ kind: 'commit_check' }] }] }] }), null);
  const ctx = relay();
  ctx.project('walnut', 'Walnut');
  ctx.verified('walnut', 'parser');
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS;
  assert.equal(ctx.items().length, 1);
  ctx.db.prepare('UPDATE projects SET repo_json = NULL').run();
  assert.equal(ctx.card.items().length, 1, 'a read within the minute: the last view');
  assert.deepEqual(ctx.items(), [], 'no repo: no commit warnings');
  ctx.db.prepare('UPDATE projects SET repo_json = ?').run(JSON.stringify({ url: 'https://example.com/demo.git', branch: 'main' }));
  assert.equal(ctx.items().length, 1);
  ctx.db.prepare('UPDATE projects SET archived_at = ?').run(iso(ctx.clock.now));
  assert.deepEqual(ctx.items(), [], 'archived: none');
});

test('the browsers\' Inbox is told when a project\'s commit_pending warnings come and go, not on every evaluation', () => {
  const ctx = relay();
  const walnutId = ctx.project('walnut', 'Walnut');
  ctx.verified('walnut', 'parser');
  const w = ctx.parts.warnings();
  const told = () => ctx.pushed.filter((event) => event === INBOX_REMOTE_CHANGED_EVENT).length;
  w.evaluate(walnutId);
  const before = told();
  ctx.clock.now = T0 + COMMIT_PENDING_AFTER_MS;
  w.evaluate(walnutId);
  assert.equal(told(), before + 1, 'it came');
  w.evaluate(walnutId);
  assert.equal(told(), before + 1, 'unchanged: not told again');
  ctx.service.setSliceState(agent('conv-again'), 'walnut', 'parser', { state: 'verified', commit: COMMIT }, {
    commitCheck: { result: 'ok', commit: COMMIT, checkedAt: iso(ctx.clock.now), relayId: SELF, ref: 'refs/remotes/origin/main' },
  });
  assert.equal(told(), before + 2, 'the write\'s evaluation: it went');
});

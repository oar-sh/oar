import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { RELAY_EVENT_LEAD } from '../../shared/relay-events.mjs';
import { buildRelayScheduleMessageText } from '../../shared/relay-schedules.mjs';
import { createProjectParts } from './project-tool.mjs';
import { readAction, writeAnswer } from './project-peer.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { USAGE_WARNING_KIND } from './project-usage-links.mjs';
import { REMOTE_RELAY_TOOL_DESCRIPTION } from '../../shared/remote-relay-contract.mjs';
import {
  COMMIT_PENDING_AFTER_MS,
  WARNINGS_EVENTS_MAX,
  WARNINGS_HOLD_DOWN_MS,
  WARNINGS_SWEEP_EVERY_MS,
  WARNINGS_SWEEP_FIRST_MS,
  WARNINGS_TOLD_BYTES_MAX,
  WARNINGS_TOLD_KEYS_MAX,
  WARNINGS_TOLD_PROJECTS_MAX,
  WARNINGS_TOLD_SETTING,
  WARNING_KINDS,
  commitPendingText,
  verifiedBeforeDependencyText,
  warningsOf,
} from './project-warnings.mjs';

// Project warnings: computed when read; a new one is told once as a
// project_changed event by the relay.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const SELF = 'relay-fixture-home';
const quiet = { log() {}, warn() {} };
const owner = { kind: 'person' };
const agent = (conversationId) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'home', calledAs: conversationId, rights: ['slices', 'milestones', 'projects'], lineage: [] });
const iso = (ms) => new Date(ms).toISOString();

// ─── The conditions (pure) ───────────────────────────────────────────────────

function view({ state = 'active', repo = null, staleDays = 3, slices = [], archived = false, moving = false } = {}) {
  return {
    project: { id: 'prj_1', key: 'walnut', state, repo, staleDays, archived, moving },
    milestones: [{ id: 'mil_1', key: 'm1', slices: slices.map((slice, i) => ({ id: `slc_${i + 1}`, key: `s${i + 1}`, dependsOn: [], ...slice })) }],
  };
}
const kinds = (result) => result.all.map((w) => `${w.kind}:${w.sliceKey || ''}`);

test('stale_in_progress: no activity for the stale days; the latest activity, a running turn, the resume and a pause count', () => {
  const claimed = { relayId: SELF, conversationId: 'conv-a', at: iso(T0) };
  const v = view({ slices: [{ state: 'in_progress', claimed }] });
  assert.deepEqual(kinds(warningsOf({ view: v, now: T0 + 3 * DAY - 1 })), []);
  const stale = warningsOf({ view: v, now: T0 + 3 * DAY });
  assert.deepEqual(kinds(stale), ['stale_in_progress:s1']);
  assert.equal(stale.all[0].since, iso(T0 + 3 * DAY));
  assert.equal(stale.bySlice.get('slc_1').length, 1);
  const recent = { lastBySlice: new Map([['slc_1', T0 + DAY]]) };
  assert.deepEqual(kinds(warningsOf({ view: v, activity: recent, now: T0 + 3 * DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: v, activity: { runningSlices: new Set(['slc_1']) }, now: T0 + 9 * DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: v, activity: { resumedAt: T0 + 2 * DAY }, now: T0 + 4 * DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: v, activity: { confirmedAt: T0 + 2 * DAY }, now: T0 + 4 * DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: view({ state: 'paused', slices: [{ state: 'in_progress', claimed }] }), now: T0 + 9 * DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: view({ staleDays: 1, slices: [{ state: 'in_progress', claimed }] }), now: T0 + DAY })), ['stale_in_progress:s1']);
});

test('stale_implemented: from its implemented time; waiting on the owner it is shown, not told', () => {
  const v = view({ slices: [{ state: 'implemented', implemented: { at: iso(T0) } }] });
  assert.deepEqual(kinds(warningsOf({ view: v, now: T0 + 3 * DAY - 1 })), []);
  const stale = warningsOf({ view: v, now: T0 + 3 * DAY });
  assert.deepEqual(kinds(stale), ['stale_implemented:s1']);
  assert.equal(stale.all[0].quiet, undefined);
  const owner = warningsOf({ view: view({ slices: [{ state: 'implemented', implemented: { at: iso(T0) }, awaitingOwner: true }] }), now: T0 + 3 * DAY });
  assert.equal(owner.all[0].quiet, true);
  assert.match(owner.all[0].text, /waits on the owner/);
});

test('commit_check: a verified slice\'s missing or not_on_target check, only with a repo; a pending one is shown quiet until commit_pending', () => {
  const repo = { url: 'https://example.com/demo.git', branch: 'main' };
  const verified = (commitCheck, checkedAt = iso(T0)) => ({ state: 'verified', commitCheck, commitCheckedAt: checkedAt, verified: { at: iso(T0), check: { result: commitCheck, checkedAt } } });
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices: [verified('missing'), verified('not_on_target'), verified('ok')] }), now: T0 })), ['commit_check:s1', 'commit_check:s2']);
  assert.deepEqual(kinds(warningsOf({ view: view({ slices: [verified('missing')] }), now: T0 })), []);
  const early = warningsOf({ view: view({ repo, slices: [verified('pending')] }), now: T0 + COMMIT_PENDING_AFTER_MS - 1 });
  assert.deepEqual(kinds(early), ['commit_check:s1']);
  assert.equal(early.all[0].quiet, true);
  assert.equal(early.all[0].since, iso(T0));
  // A verification waiting on the owner whose evidence check is pending:
  // told after an hour, from the check's time.
  const waiting = view({ repo, slices: [{ state: 'implemented', implemented: { at: iso(T0) }, awaitingOwner: true }] });
  const pending = [{ sliceId: 'slc_1', evidence: { check: { result: 'pending', checkedAt: iso(T0) } } }];
  assert.deepEqual(kinds(warningsOf({ view: waiting, pending, now: T0 })), ['commit_check:s1']);
  assert.equal(warningsOf({ view: waiting, pending, now: T0 + 60 * 60 * 1000 - 1 }).all[0].quiet, true);
  assert.equal(warningsOf({ view: waiting, pending, now: T0 + 60 * 60 * 1000 }).all[0].quiet, undefined);
  assert.deepEqual(kinds(warningsOf({ view: waiting, pending, now: T0 + 9 * DAY })), ['stale_implemented:s1', 'commit_check:s1']);
  assert.deepEqual(kinds(warningsOf({ view: waiting, pending: [{ sliceId: 'slc_1', evidence: { check: { result: 'missing' } } }], now: T0 })), []);
});

test('commit_pending: a verified slice whose check is still pending 2 hours after the verification, on the home\'s clock; gone with a definitive check or off verified', () => {
  const repo = { url: 'https://example.com/demo.git', branch: 'main' };
  // The check ran a day before the booking (a queued write): the verification counts.
  const pendingSlice = (extra = {}) => ({ state: 'verified', commitCheck: 'pending', commitCheckedAt: iso(T0 - DAY), verified: { at: iso(T0), check: { result: 'pending', reason: 'ref_missing', checkedAt: iso(T0 - DAY) } }, ...extra });
  assert.equal(COMMIT_PENDING_AFTER_MS, 2 * 60 * 60 * 1000);
  const before = warningsOf({ view: view({ repo, slices: [pendingSlice()] }), now: T0 + COMMIT_PENDING_AFTER_MS - 1 });
  assert.deepEqual(kinds(before), ['commit_check:s1']);
  assert.equal(before.all[0].quiet, true);
  const after = warningsOf({ view: view({ repo, slices: [pendingSlice()] }), now: T0 + COMMIT_PENDING_AFTER_MS });
  assert.deepEqual(kinds(after), ['commit_pending:s1']);
  assert.equal(after.all[0].quiet, undefined);
  assert.equal(after.all[0].since, iso(T0 + COMMIT_PENDING_AFTER_MS));
  assert.equal(after.all[0].text, commitPendingText('ref_missing'));
  assert.match(after.all[0].text, /^Verified, but the commit check is still pending after 2 hours \(ref_missing\): nothing has confirmed the commit is on the target branch\. The owner can Check again or Reopen; an agent in a checkout of the repo can book verified again to run the check\.$/);
  assert.match(commitPendingText(''), /pending after 2 hours: nothing/);
  // A done project keeps it; no repo, a definitive check or another state: none.
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, state: 'done', slices: [pendingSlice()] }), now: T0 + DAY })), ['commit_pending:s1']);
  assert.deepEqual(kinds(warningsOf({ view: view({ slices: [pendingSlice()] }), now: T0 + DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices: [pendingSlice({ commitCheck: 'ok', verified: { at: iso(T0), check: { result: 'ok', checkedAt: iso(T0 + DAY) } } })] }), now: T0 + DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices: [pendingSlice({ commitCheck: 'missing', verified: { at: iso(T0), check: { result: 'missing', checkedAt: iso(T0 + DAY) } } })] }), now: T0 + DAY })), ['commit_check:s1']);
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices: [pendingSlice({ state: 'implemented', implemented: { at: iso(T0) } })] }), now: T0 + DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices: [pendingSlice({ state: 'dropped' })] }), now: T0 + DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, state: 'paused', slices: [pendingSlice()] }), now: T0 + DAY })), []);
});

test('commit_drift: a verified commit a later check no longer finds; the slice stays verified', () => {
  const drift = { result: 'not_on_target', checkedAt: iso(T0 + DAY), ref: 'refs/remotes/origin/main', driftFrom: 'ok' };
  const result = warningsOf({ view: view({ slices: [{ state: 'verified', commitCheck: 'ok', verified: { at: iso(T0), check: { result: 'ok' }, drift } }] }), now: T0 + 2 * DAY });
  assert.deepEqual(kinds(result), ['commit_drift:s1']);
  assert.equal(result.all[0].since, iso(T0 + DAY));
});

test('unverified_dependency: in any milestone, one neither verified nor dropped, in words; a missing one, a dropped one and a verified one with a failed check do not', () => {
  const v = view({
    slices: [
      { state: 'verified', commitCheck: 'missing' },
      { state: 'dropped' },
      { state: 'in_progress', dependsOn: ['slc_1'], claimed: { at: iso(T0) } },
      { state: 'in_progress', dependsOn: ['slc_2', 'slc_9'], claimed: { at: iso(T0) } },
      { state: 'planned' },
      { state: 'in_progress', dependsOn: ['slc_5', 's3', 'slc_2', 'slc_9'], claimed: { at: iso(T0) } },
    ],
  });
  const result = warningsOf({ view: v, now: T0 });
  assert.deepEqual(kinds(result), ['unverified_dependency:s6']);
  assert.equal(result.all[0].text, 'Depends on slices not verified: s5 (planned), s3 (in progress).');
});

test('none for a draft, an archived or a moving project or a dropped slice; a done project keeps the commit kinds only', () => {
  const repo = { url: 'https://example.com/demo.git', branch: 'main' };
  const slices = [
    { state: 'in_progress', claimed: { at: iso(T0) }, dependsOn: ['slc_4'] },
    { state: 'verified', commitCheck: 'missing', verified: { at: iso(T0), check: { result: 'missing' }, drift: { result: 'missing', checkedAt: iso(T0) } } },
    { state: 'dropped', claimed: { at: iso(T0) }, dependsOn: ['slc_4'] },
    { state: 'planned' },
  ];
  for (const options of [{ state: 'draft' }, { archived: true }, { moving: true }]) {
    assert.equal(warningsOf({ view: view({ repo, slices, ...options }), now: T0 + 9 * DAY }).count, 0);
  }
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices }), now: T0 + 9 * DAY })), ['stale_in_progress:s1', 'unverified_dependency:s1', 'commit_check:s2', 'commit_drift:s2']);
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices, state: 'done' }), now: T0 + 9 * DAY })), ['commit_check:s2', 'commit_drift:s2']);
});

test('a parked milestone\'s slices are never stale; their commit and dependency kinds stay', () => {
  const repo = { url: 'https://example.com/demo.git', branch: 'main' };
  const slices = [
    { state: 'in_progress', claimed: { at: iso(T0) }, dependsOn: ['slc_4'] },
    { state: 'implemented', implemented: { at: iso(T0) } },
    { state: 'verified', commitCheck: 'missing', verified: { at: iso(T0), check: { result: 'missing' }, drift: { result: 'missing', checkedAt: iso(T0) } } },
    { state: 'planned' },
  ];
  const open = view({ repo, slices });
  assert.deepEqual(kinds(warningsOf({ view: open, now: T0 + 9 * DAY })), ['stale_in_progress:s1', 'unverified_dependency:s1', 'stale_implemented:s2', 'commit_check:s3', 'commit_drift:s3']);
  const parked = { ...open, milestones: open.milestones.map((milestone) => ({ ...milestone, state: 'parked' })) };
  assert.deepEqual(kinds(warningsOf({ view: parked, now: T0 + 9 * DAY })), ['unverified_dependency:s1', 'commit_check:s3', 'commit_drift:s3']);
  // Only the parked milestone's: a slice of an open one next to it stays stale.
  const mixed = { ...open, milestones: [...parked.milestones, { id: 'mil_2', key: 'm2', state: 'open', slices: [{ id: 'slc_9', key: 's9', state: 'implemented', implemented: { at: iso(T0) }, dependsOn: [] }] }] };
  assert.deepEqual(kinds(warningsOf({ view: mixed, now: T0 + 9 * DAY })), ['unverified_dependency:s1', 'commit_check:s3', 'commit_drift:s3', 'stale_implemented:s9']);
});

test('a paused project shows only working_while_paused; the commit and dependency kinds come back once it runs again', () => {
  const repo = { url: 'https://example.com/demo.git', branch: 'main' };
  const slices = [
    { state: 'verified', commitCheck: 'missing', commitCheckedAt: iso(T0), verified: { at: iso(T0), check: { result: 'missing', checkedAt: iso(T0) } } },
    { state: 'verified', commitCheck: 'ok', verified: { at: iso(T0), check: { result: 'ok' }, drift: { result: 'not_on_target', checkedAt: iso(T0), ref: 'refs/remotes/origin/main', driftFrom: 'ok' } } },
    { state: 'in_progress', dependsOn: ['slc_4'], claimed: { at: iso(T0) } },
    { state: 'planned' },
  ];
  const activity = { workingWhilePaused: 1, pausedAt: T0 };
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices, state: 'paused' }), activity, now: T0 + DAY })), ['working_while_paused:']);
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices, state: 'paused' }), now: T0 + DAY })), []);
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices }), now: T0 + DAY })), ['commit_check:s1', 'commit_drift:s2', 'unverified_dependency:s3']);
});

// ─── The evaluator ───────────────────────────────────────────────────────────

function relay({ timers = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { now: T0 };
  const events = [];
  const pushed = [];
  const relayEvents = { useProjects() {}, recordProjectChanged: (detail) => { events.push(detail); return 1; } };
  const parts = createProjectParts({ db, selfRelayId: () => SELF, relayEvents, emit: (event, payload) => pushed.push(payload?.projectId), now: () => clock.now, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut' });
  service.addMilestone(owner, 'walnut', { key: 'm1', title: 'First' });
  const projectId = service.readProject('walnut', { historyLimit: 0 }).project.id;
  return { db, clock, events, pushed, parts, service, projectId, timers };
}

function addSlices(ctx, keys, state = 'in_progress', conversationId = 'conv-worker') {
  for (const key of keys) {
    ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key });
    if (state === 'in_progress') ctx.service.setSliceState(agent(conversationId), 'walnut', key, { state: 'in_progress' });
  }
}

function session(ctx, id, { sliceKey = null, createdAt = ctx.clock.now } = {}) {
  const view = ctx.service.readProject('walnut', { historyLimit: 0 });
  const sliceId = sliceKey ? view.milestones.flatMap((m) => m.slices).find((s) => s.key === sliceKey).id : null;
  ctx.db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at, project_ref_json) VALUES (?, ?, 'agent', ?, ?, ?)`)
    .run(id, id, iso(createdAt), iso(createdAt), JSON.stringify({ homeRelayId: SELF, projectId: ctx.projectId, sliceId }));
}

const assistant = (ctx, conversationId, at) => ctx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES (?, ?, 'assistant', 'done', ?)`)
  .run(`msg-${conversationId}-${at}`, conversationId, iso(at));
const running = (ctx, conversationId, at, text = 'go on') => ctx.db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp, processing_at) VALUES (?, ?, ?, 'processing', ?, ?)`)
  .run(`q-${conversationId}-${at}`, conversationId, text, iso(at), iso(at));
const warningEvents = (ctx) => ctx.events.filter((event) => event.change === 'warning');

test('a new warning is told once by the relay; a project seen first is taken in silently', () => {
  const ctx = relay();
  addSlices(ctx, ['parser']);
  ctx.clock.now = T0 + 3 * DAY;
  ctx.parts.warnings().evaluate(ctx.projectId);
  assert.deepEqual(warningEvents(ctx).map(({ warning, sliceKey, actor, projectKey }) => ({ warning, sliceKey, actor, projectKey })),
    [{ warning: 'stale_in_progress', sliceKey: 'parser', actor: 'relay', projectKey: 'walnut' }]);
  assert.ok(ctx.pushed.includes(ctx.projectId));
  ctx.parts.warnings().evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 1);
  assert.ok(ctx.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WARNINGS_TOLD_SETTING));

  // Another relay process (a restart) with warnings already present: no event again.
  const again = createProjectParts({ db: ctx.db, selfRelayId: () => SELF, relayEvents: { useProjects() {}, recordProjectChanged: (d) => { ctx.events.push(d); return 1; } }, now: () => ctx.clock.now, logger: quiet });
  again.warnings().evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 1);

  // A project the told set has never seen: its warnings are taken in silently.
  ctx.db.prepare('DELETE FROM app_settings WHERE key = ?').run(WARNINGS_TOLD_SETTING);
  const fresh = createProjectParts({ db: ctx.db, selfRelayId: () => SELF, relayEvents: { useProjects() {}, recordProjectChanged: (d) => { ctx.events.push(d); return 1; } }, now: () => ctx.clock.now, logger: quiet });
  fresh.warnings().evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 1);
});

test('at most five events per evaluation, then one with the count of the rest', () => {
  const ctx = relay();
  addSlices(ctx, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7']);
  ctx.clock.now = T0 + 3 * DAY;
  ctx.parts.warnings().evaluate(ctx.projectId);
  const told = warningEvents(ctx);
  assert.equal(told.length, WARNINGS_EVENTS_MAX + 1);
  assert.deepEqual(told.slice(0, WARNINGS_EVENTS_MAX).map((e) => e.warning), Array(WARNINGS_EVENTS_MAX).fill('stale_in_progress'));
  assert.deepEqual(told.at(-1), { projectId: ctx.projectId, projectKey: 'walnut', change: 'warning', count: 2, actor: 'relay' });
});

test('hold-down: a warning back within the hour is not told again; gone past it, it is forgotten and told anew', () => {
  const ctx = relay();
  addSlices(ctx, ['parser']);
  session(ctx, 'conv-s', { sliceKey: 'parser' });
  const w = ctx.parts.warnings();
  ctx.clock.now = T0 + 3 * DAY;
  w.evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 1);
  // Activity: gone. Stale again 3 days later; the hold-down long passed.
  assistant(ctx, 'conv-s', ctx.clock.now);
  w.evaluate(ctx.projectId);
  ctx.clock.now += WARNINGS_HOLD_DOWN_MS - 1;
  w.evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 1);
  ctx.clock.now += 2;
  w.evaluate(ctx.projectId);
  ctx.clock.now = T0 + 6 * DAY;
  w.evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 2);

  // Gone and back within the hour: told once.
  const db = ctx.db;
  running(ctx, 'conv-s', ctx.clock.now);
  w.evaluate(ctx.projectId);
  db.prepare(`UPDATE queue SET status = 'done'`).run();
  ctx.clock.now += 30 * 60 * 1000;
  w.evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 2);
});

test('activity: the slice\'s sessions here, the claimer\'s notes, a compacted successor; the paired relays\' last answers', () => {
  const ctx = relay();
  addSlices(ctx, ['parser', 'lexer']);
  session(ctx, 'conv-old', { sliceKey: 'parser' });
  ctx.db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES ('conv-new', 'n', 'agent', ?, ?)`).run(iso(T0), iso(T0));
  ctx.db.prepare(`UPDATE conversations SET compacted_into = 'conv-new' WHERE id = 'conv-old'`).run();
  assistant(ctx, 'conv-new', T0 + 2 * DAY);
  const w = ctx.parts.warnings();
  ctx.clock.now = T0 + 3 * DAY;
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.sliceKey), ['lexer']);
  // The claimer's own note counts; another session's does not.
  ctx.clock.now = T0 + DAY;
  ctx.service.editSlice(agent('conv-worker'), 'walnut', 'lexer', { notes: 'halfway' });
  ctx.service.editSlice(agent('conv-other'), 'walnut', 'parser', { notes: 'a look' });
  ctx.clock.now = T0 + 3 * DAY;
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.sliceKey), []);
  ctx.clock.now = T0 + 5 * DAY;
  const lexerId = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices.find((s) => s.key === 'lexer').id;
  // A paired relay's session on the slice: its activity no later than its answer.
  w.notePaired(ctx.projectId, [{ seenAt: iso(T0 + 4 * DAY), sessions: [{ id: 'conv-far', sliceId: lexerId, working: false, lastActivityAt: iso(T0 + 9 * DAY) }] }]);
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.sliceKey), ['parser']);
});

test('activity: a paired session working only on a background task counts by its last activity; with a turn (with or without a task) up to the answer', () => {
  const ctx = relay();
  addSlices(ctx, ['lexer']);
  const w = ctx.parts.warnings();
  ctx.clock.now = T0 + 5 * DAY;
  const lexerId = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices[0].id;
  const far = (extra) => [{ seenAt: iso(T0 + 5 * DAY), sessions: [{ id: 'conv-far', sliceId: lexerId, working: true, lastActivityAt: iso(T0), ...extra }] }];
  // A task alone (its wait named): nothing moved since T0, the slice is stale.
  w.notePaired(ctx.projectId, far({ waitingOn: 'shell task' }));
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.sliceKey), ['lexer']);
  // A turn, also one with a task beside it (filings names no wait then).
  w.notePaired(ctx.projectId, far({}));
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.sliceKey), []);
});

test('activity: a note of the claimer\'s compacted successor here counts as the claimer\'s; another session\'s does not', () => {
  const ctx = relay();
  addSlices(ctx, ['lexer']);
  for (const id of ['conv-worker', 'conv-worker-2']) {
    ctx.db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, id, iso(T0), iso(T0));
  }
  ctx.db.prepare(`UPDATE conversations SET compacted_into = 'conv-worker-2' WHERE id = 'conv-worker'`).run();
  ctx.clock.now = T0 + DAY;
  ctx.service.editSlice(agent('conv-worker-2'), 'walnut', 'lexer', { notes: 'halfway' });
  ctx.clock.now = T0 + 2 * DAY;
  ctx.service.editSlice(agent('conv-other'), 'walnut', 'lexer', { notes: 'a look' });
  const w = ctx.parts.warnings();
  ctx.clock.now = T0 + 3 * DAY;
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.sliceKey), []);
  ctx.clock.now = T0 + 4 * DAY;
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => `${x.kind}:${x.since}`), [`stale_in_progress:${iso(T0 + 4 * DAY)}`]);
});

// A verified slice with a pending commit check: the project gets a repo,
// the slice is implemented by conv-worker and verified by conv-check.
const COMMIT = 'c'.repeat(40);
const HOUR = 60 * 60 * 1000;
const pendingCheck = (ctx, result = 'pending') => ({
  result, ...(result === 'pending' ? { reason: 'ref_missing' } : {}), commit: COMMIT, checkedAt: iso(ctx.clock.now), relayId: SELF, ref: 'refs/remotes/origin/main',
});
function withRepo(ctx) {
  ctx.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify({ url: 'https://example.com/demo.git', branch: 'main' }), ctx.projectId);
}
function verifiedPending(ctx, key, { ownerVerifies = false } = {}) {
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key, ownerVerifies });
  ctx.service.setSliceState(agent('conv-worker'), 'walnut', key, { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-worker'), 'walnut', key, { state: 'implemented', commit: COMMIT });
  return ctx.service.setSliceState(agent('conv-check'), 'walnut', key, { state: 'verified', checkNote: 'ran the tests', commit: COMMIT }, { commitCheck: pendingCheck(ctx) });
}
const toldKeys = (ctx) => Object.keys(JSON.parse(ctx.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WARNINGS_TOLD_SETTING).value).projects[ctx.projectId] || {});

test('commit_pending: told once at 2 hours after the verification; before, the pending check is shown and not told; a stored ok clears it', () => {
  const ctx = relay();
  withRepo(ctx);
  const w = ctx.parts.warnings();
  w.evaluate(ctx.projectId);
  const { sliceId } = verifiedPending(ctx, 'parser');
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => `${x.kind}:${!!x.quiet}`), ['commit_check:true']);
  ctx.clock.now = T0 + 2 * HOUR - 1;
  w.evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 0);
  ctx.clock.now = T0 + 2 * HOUR;
  const now = w.evaluate(ctx.projectId);
  assert.deepEqual(now.all.map((x) => x.kind), ['commit_pending']);
  assert.deepEqual(warningEvents(ctx).map(({ warning, sliceKey, actor }) => ({ warning, sliceKey, actor })), [{ warning: 'commit_pending', sliceKey: 'parser', actor: 'relay' }]);
  w.evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).length, 1, 'told once');
  // read_project shows it on the slice.
  const read = readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings: w });
  assert.deepEqual(read.milestones[0].slices[0].warnings.map((x) => [x.kind, x.since]), [['commit_pending', iso(T0 + 2 * HOUR)]]);
  // Another session's re-check answers ok: stored, the warning is gone.
  const verifiedAt = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices[0].verified.at;
  const answer = ctx.service.setSliceState(agent('conv-later'), 'walnut', 'parser', { state: 'verified' }, { commitCheck: pendingCheck(ctx, 'ok'), recheckOf: verifiedAt });
  assert.equal(answer.rechecked, true);
  assert.equal(answer.sliceId, sliceId);
  assert.deepEqual(w.evaluate(ctx.projectId).all, []);
});

test('commit_pending after a told commit_check of the same slice is not told again (an upgrade); the told key is held while the check is shown quiet', () => {
  const ctx = relay();
  withRepo(ctx);
  const w = ctx.parts.warnings();
  w.evaluate(ctx.projectId);
  const { sliceId } = verifiedPending(ctx, 'parser');
  // What a relay before this told after an hour: commit_check of the slice.
  ctx.db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
    .run(WARNINGS_TOLD_SETTING, JSON.stringify({ v: 1, projects: { [ctx.projectId]: { [`commit_check:${sliceId}`]: {} } } }), iso(T0));
  const fresh = createProjectParts({ db: ctx.db, selfRelayId: () => SELF, relayEvents: { useProjects() {}, recordProjectChanged: (d) => { ctx.events.push(d); return 1; } }, now: () => ctx.clock.now, logger: quiet });
  ctx.clock.now = T0 + 60 * 1000;
  fresh.warnings().evaluate(ctx.projectId);
  // Past the hold-down while still shown quiet: the told key stays.
  ctx.clock.now = T0 + 60 * 1000 + WARNINGS_HOLD_DOWN_MS;
  fresh.warnings().evaluate(ctx.projectId);
  assert.deepEqual(toldKeys(ctx), [`commit_check:${sliceId}`]);
  ctx.clock.now = T0 + 2 * HOUR;
  assert.deepEqual(fresh.warnings().evaluate(ctx.projectId).all.map((x) => x.kind), ['commit_pending']);
  assert.equal(warningEvents(ctx).length, 0);
  assert.deepEqual(toldKeys(ctx).sort(), [`commit_check:${sliceId}`, `commit_pending:${sliceId}`]);

  // Without such a told key, the same switch is told.
  const other = relay();
  withRepo(other);
  other.parts.warnings().evaluate(other.projectId);
  verifiedPending(other, 'parser');
  other.clock.now = T0 + 2 * HOUR;
  other.parts.warnings().evaluate(other.projectId);
  assert.deepEqual(warningEvents(other).map((e) => e.warning), ['commit_pending']);
});

test('the owner-verifies wait: its pending commit_check told after an hour counts the commit_pending after the owner\'s verify as told', () => {
  const ctx = relay();
  withRepo(ctx);
  const w = ctx.parts.warnings();
  w.evaluate(ctx.projectId);
  const asked = verifiedPending(ctx, 'parser', { ownerVerifies: true });
  assert.equal(asked.status, 'awaiting_owner');
  ctx.clock.now = T0 + HOUR;
  w.evaluate(ctx.projectId);
  assert.deepEqual(warningEvents(ctx).map((e) => e.warning), ['commit_check']);
  ctx.clock.now = T0 + 90 * 60 * 1000;
  ctx.service.decideVerification(owner, 'walnut', asked.verificationId, { decision: 'verify' });
  const after = w.evaluate(ctx.projectId);
  assert.deepEqual(after.all.map((x) => `${x.kind}:${!!x.quiet}:${x.since}`), [`commit_check:true:${iso(T0 + 90 * 60 * 1000)}`], 'pending since the owner\'s verify');
  ctx.clock.now = T0 + 90 * 60 * 1000 + 2 * HOUR;
  assert.deepEqual(w.evaluate(ctx.projectId).all.map((x) => x.kind), ['commit_pending']);
  assert.deepEqual(warningEvents(ctx).map((e) => e.warning), ['commit_check'], 'no second tell');
});

test('working_while_paused: this relay\'s sessions made before the pause running a turn started after it, not automated ones', () => {
  const ctx = relay();
  addSlices(ctx, ['parser']);
  session(ctx, 'conv-a');
  session(ctx, 'conv-b');
  session(ctx, 'conv-c');
  ctx.clock.now = T0 + 1000;
  ctx.service.updateProject(owner, 'walnut', { state: 'paused' });
  session(ctx, 'conv-late', { createdAt: T0 + 2000 });
  running(ctx, 'conv-a', T0 + 5000);
  running(ctx, 'conv-b', T0 + 5000, `${RELAY_EVENT_LEAD} turn_end`);
  running(ctx, 'conv-c', T0 + 500);
  running(ctx, 'conv-late', T0 + 5000);
  const result = ctx.parts.warnings().evaluate(ctx.projectId);
  assert.deepEqual(result.project.map((w) => w.kind), ['working_while_paused']);
  assert.match(result.project[0].text, /^1 session on this relay runs a turn/);
  assert.equal(result.project[0].since, iso(T0 + 1000));
  running(ctx, 'conv-a', T0 + 6000, buildRelayScheduleMessageText({ id: 'sch_1', text: 'check' }));
  ctx.db.prepare(`DELETE FROM queue WHERE id = ?`).run(`q-conv-a-${T0 + 5000}`);
  assert.equal(ctx.parts.warnings().evaluate(ctx.projectId).count, 0);
});

test('the read shapes: list rows carry a count; read_project warnings always, a slice\'s only when it has any', () => {
  const ctx = relay();
  addSlices(ctx, ['parser']);
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key: 'lexer', title: 'lexer' });
  const warnings = ctx.parts.warnings();
  const before = readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings });
  assert.deepEqual(before.warnings, []);
  assert.equal(readAction(ctx.service, 'list_projects', {}, { warnings }).projects[0].warnings, 0);
  ctx.clock.now = T0 + 3 * DAY;
  ctx.service.editSlice(owner, 'walnut', 'lexer', { notes: 'later' });
  const read = readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings });
  assert.deepEqual(read.warnings.map((w) => Object.keys(w).sort()), [['kind', 'since', 'sliceId', 'sliceKey', 'text']]);
  const [parser, lexer] = read.milestones[0].slices;
  assert.equal(parser.warnings[0].kind, 'stale_in_progress');
  assert.equal('warnings' in lexer, false);
  assert.equal(readAction(ctx.service, 'list_projects', {}, { warnings }).projects[0].warnings, 1);
  assert.equal('warnings' in readAction(ctx.service, 'list_projects', {}).projects[0], false);
});

test('the told set drops a deleted project\'s entries, and a dropped slice\'s at once', () => {
  const ctx = relay();
  addSlices(ctx, ['parser', 'lexer']);
  const w = ctx.parts.warnings();
  ctx.clock.now = T0 + 3 * DAY;
  w.evaluate(ctx.projectId);
  const told = () => JSON.parse(ctx.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WARNINGS_TOLD_SETTING).value).projects[ctx.projectId];
  assert.equal(Object.keys(told()).length, 2);
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'dropped', note: 'not needed' });
  assert.deepEqual(Object.keys(told()), [`stale_in_progress:${ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices[0].id}`]);
  ctx.service.deleteProject(owner, 'walnut', { confirm: true });
  assert.equal(told(), undefined);
});

test('the sweep: first after two minutes, then every ten, on a timer it stops', async () => {
  const ctx = relay();
  addSlices(ctx, ['parser']);
  const timers = [];
  const { createProjectWarnings } = await import('./project-warnings.mjs');
  const w = createProjectWarnings({
    parts: ctx.parts,
    record: (detail) => { ctx.events.push(detail); return 1; },
    now: () => ctx.clock.now,
    logger: quiet,
    setTimer: (fn, delay) => { const timer = { fn, delay, unref() { timer.unrefd = true; } }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.cleared = true; },
  });
  w.start();
  w.start();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, WARNINGS_SWEEP_FIRST_MS);
  assert.equal(timers[0].unrefd, true);
  ctx.clock.now = T0 + 3 * DAY;
  await timers[0].fn();
  assert.equal(timers.length, 2);
  assert.equal(timers[1].delay, WARNINGS_SWEEP_EVERY_MS);
  // The writes' evaluation saw the project without warnings; the sweep tells the new one.
  assert.deepEqual(warningEvents(ctx).map((event) => event.warning), ['stale_in_progress']);
  w.stop();
  assert.equal(timers[1].cleared, true);
  await timers[1].fn();
  assert.equal(timers.length, 2);
  ctx.parts.stop();
});

test('the sweep on a relay with no id yet (a bare start) makes none and sweeps nothing; with the id it sweeps', async () => {
  const { createProjectWarnings } = await import('./project-warnings.mjs');
  const db = new Database(':memory:');
  applySchema(db);
  let stored = '';
  const made = [];
  const relays = {
    list: () => [],
    instanceId: ({ create = true } = {}) => {
      if (!stored && create) { stored = SELF; made.push(SELF); }
      return stored;
    },
  };
  const parts = createProjectParts({ db, selfRelayId: () => relays.instanceId(), relays, now: () => T0, logger: quiet });
  const asked = [];
  const w = createProjectWarnings({ parts, gather: () => ({ gather: async (projectId) => { asked.push(projectId); return []; } }), logger: quiet });
  await w.sweepOnce({ fromTimer: true });
  assert.deepEqual(made, [], 'no relay id is made by the sweep');
  assert.deepEqual(asked, []);
  // The first project write makes the id; the next sweep sees that project.
  parts.service().createProject(owner, { key: 'walnut', name: 'Walnut' });
  assert.deepEqual(made, [SELF]);
  await w.sweepOnce();
  assert.equal(asked.length, 1);
  parts.stop();
});

test('the sweep asks the paired relays once per project, before it evaluates: a slice a paired session works on is not told stale, one nobody works on is, with no second asking', async () => {
  const { createProjectWarnings } = await import('./project-warnings.mjs');
  const sweeper = (answer) => {
    const ctx = relay();
    addSlices(ctx, ['parser']);
    const sliceId = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices[0].id;
    const calls = [];
    const evaluatedAfter = [];
    const w = createProjectWarnings({
      parts: ctx.parts,
      gather: () => ({ gather: async (projectId, options) => { calls.push([projectId, options]); return answer(ctx, sliceId); } }),
      record: (detail) => { ctx.events.push(detail); evaluatedAfter.push(calls.length); return 1; },
      now: () => ctx.clock.now,
      logger: quiet,
    });
    ctx.clock.now = T0 + 3 * DAY;
    return { ctx, w, calls, evaluatedAfter };
  };
  const working = (ctx, sliceId) => [{ relayId: 'relay-b', seenAt: iso(ctx.clock.now), sessions: [{ id: 'conv-far', sliceId, working: true, lastActivityAt: iso(T0) }] }];

  // Local data alone would raise stale_in_progress; a paired relay's session is in a turn on the slice.
  const busy = sweeper(working);
  await busy.w.sweepOnce();
  assert.deepEqual(busy.calls, [[busy.ctx.projectId, { ask: true }]]);
  assert.deepEqual(warningEvents(busy.ctx), []);
  // The next sweep asks once more; the session is gone by then, and the warning is told after that asking.
  let gone = false;
  const later = sweeper((ctx, sliceId) => (gone ? [{ relayId: 'relay-b', seenAt: iso(ctx.clock.now), sessions: [] }] : working(ctx, sliceId)));
  await later.w.sweepOnce();
  gone = true;
  await later.w.sweepOnce();
  assert.deepEqual(later.calls.map(([, options]) => options), [{ ask: true }, { ask: true }]);
  assert.deepEqual(warningEvents(later.ctx).map((event) => event.warning), ['stale_in_progress']);
  assert.deepEqual(later.evaluatedAfter, [2]);

  // Nobody works on it anywhere: one asking, then told.
  const idle = sweeper(() => []);
  await idle.w.sweepOnce();
  assert.deepEqual(idle.calls, [[idle.ctx.projectId, { ask: true }]]);
  assert.deepEqual(warningEvents(idle.ctx).map((event) => event.warning), ['stale_in_progress']);
  assert.deepEqual(idle.evaluatedAfter, [1]);
  // Nothing stale at all: still exactly one asking a sweep (the background pull), nothing told.
  const fresh = sweeper(() => []);
  fresh.ctx.clock.now = T0 + 1000;
  await fresh.w.sweepOnce();
  assert.deepEqual(fresh.calls, [[fresh.ctx.projectId, { ask: true }]]);
  assert.deepEqual(warningEvents(fresh.ctx), []);
  for (const each of [busy, later, idle, fresh]) each.ctx.parts.stop();
});

test('the told set is bounded: at most 200 projects of 200 keys and 256 KiB, the least recently evaluated dropped first', () => {
  const ctx = relay();
  addSlices(ctx, ['parser']);
  const projects = {};
  for (let p = 0; p < WARNINGS_TOLD_PROJECTS_MAX; p += 1) {
    const keys = {};
    for (let k = 0; k < WARNINGS_TOLD_KEYS_MAX + 20; k += 1) keys[`stale_in_progress:slc_${String(p).padStart(3, '0')}_${String(k).padStart(40, '0')}`] = {};
    projects[`prj_old_${String(p).padStart(3, '0')}`] = keys;
  }
  ctx.db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(WARNINGS_TOLD_SETTING, JSON.stringify({ v: 1, projects }), iso(T0));
  ctx.clock.now = T0 + 3 * DAY;
  // A relay process started on that value.
  const later = createProjectParts({ db: ctx.db, selfRelayId: () => SELF, relayEvents: { useProjects() {}, recordProjectChanged: () => 1 }, now: () => ctx.clock.now, logger: quiet });
  later.warnings().evaluate(ctx.projectId);
  const value = ctx.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WARNINGS_TOLD_SETTING).value;
  assert.ok(value.length <= WARNINGS_TOLD_BYTES_MAX, String(value.length));
  const kept = JSON.parse(value).projects;
  const ids = Object.keys(kept);
  assert.ok(ids.length <= WARNINGS_TOLD_PROJECTS_MAX);
  assert.equal(ids.at(-1), ctx.projectId, 'the project just evaluated stays');
  assert.equal(ids.includes('prj_old_000'), false, 'the oldest went first');
  assert.ok(ids.includes(`prj_old_${WARNINGS_TOLD_PROJECTS_MAX - 1}`));
  assert.ok(Object.values(kept).every((keys) => Object.keys(keys).length <= WARNINGS_TOLD_KEYS_MAX));
  later.stop();
  ctx.parts.stop();
});

test('the told set past its bound drops a project without told warnings first, never the one just seen', () => {
  const ctx = relay();
  addSlices(ctx, ['parser']);
  const projects = {};
  for (let p = 0; p < WARNINGS_TOLD_PROJECTS_MAX; p += 1) {
    const id = `prj_old_${String(p).padStart(3, '0')}`;
    projects[id] = p === 100 ? {} : { [`stale_in_progress:slc_${p}`]: {} };
  }
  ctx.db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(WARNINGS_TOLD_SETTING, JSON.stringify({ v: 1, projects }), iso(T0));
  const stored = () => Object.keys(JSON.parse(ctx.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WARNINGS_TOLD_SETTING).value).projects);
  const later = createProjectParts({ db: ctx.db, selfRelayId: () => SELF, relayEvents: { useProjects() {}, recordProjectChanged: () => 1 }, now: () => ctx.clock.now, logger: quiet });
  // Seen first without warnings: an empty entry, kept over the others.
  later.warnings().evaluate(ctx.projectId);
  let ids = stored();
  assert.equal(ids.length, WARNINGS_TOLD_PROJECTS_MAX);
  assert.equal(ids.includes('prj_old_100'), false, 'the one without told warnings went');
  assert.ok(ids.includes('prj_old_000'), 'the least recently evaluated with told warnings stays');
  assert.ok(ids.includes(ctx.projectId));
  later.stop();
  ctx.parts.stop();
});

// The owner's Reopen (reopened). A slice through to verified by agents: conv-maker implements, conv-checker verifies.
function verifiedByAgents(ctx, key) {
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key });
  ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'implemented', commit: 'c'.repeat(40), branch: 'feat/x' });
  ctx.service.setSliceState(agent('conv-checker'), 'walnut', key, { state: 'verified', checkNote: 'ran it' });
}
const reopenedOf = (result) => result.all.filter((w) => w.kind === 'reopened').map((w) => [w.sliceKey, w.text, !!w.quiet]);

test('reopened: the owner\'s Reopen of a verified slice shows on it, not told; its text follows the state; verified again or dropped clears it', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  w.evaluate(ctx.projectId);
  verifiedByAgents(ctx, 'parser');
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)), []);
  ctx.clock.now = T0 + 60_000;
  ctx.service.setSliceState(owner, 'walnut', 'parser', { state: 'implemented', note: 'the import drops a row' });
  const shown = w.evaluate(ctx.projectId);
  assert.deepEqual(reopenedOf(shown), [['parser', 'Reopened by the owner; waits for a checker.', true]]);
  assert.equal(shown.all.find((x) => x.kind === 'reopened').since, iso(T0 + 60_000));
  assert.equal(warningEvents(ctx).length, 0, 'shown, not told: the agents had their message');
  const read = readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings: w });
  assert.deepEqual(read.milestones[0].slices[0].warnings.map((x) => x.kind), ['reopened']);
  // An agent's moves keep it; the text says the state as it is now.
  ctx.service.setSliceState(agent('conv-maker'), 'walnut', 'parser', { state: 'in_progress', note: 'fixing the import' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)), [['parser', 'Reopened by the owner; in progress again, its work is not done.', true]]);
  ctx.service.setSliceState(agent('conv-maker'), 'walnut', 'parser', { state: 'implemented', commit: 'd'.repeat(40), branch: 'feat/x' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)).map(([, text]) => text), ['Reopened by the owner; waits for a checker.']);
  // A checker verifies it again: gone.
  ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'parser', { state: 'verified', checkNote: 'ran it again' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)), []);
  // Reopened again, then dropped: gone.
  ctx.service.setSliceState(owner, 'walnut', 'parser', { state: 'in_progress', note: 'still wrong' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)).map(([, text]) => text), ['Reopened by the owner; in progress again, its work is not done.']);
  ctx.service.setSliceState(owner, 'walnut', 'parser', { state: 'dropped', note: 'not needed' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)), []);
});

test('reopened: reopened, dropped, then taken back to planned shows none; the drop settled the reopen', () => {
  // A dropped slice shows no warnings at all, so only the way back to planned
  // shows whether the drop itself cleared the reopen.
  const ctx = relay();
  const w = ctx.parts.warnings();
  verifiedByAgents(ctx, 'parser');
  ctx.service.setSliceState(owner, 'walnut', 'parser', { state: 'in_progress', note: 'still wrong' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)).map(([key]) => key), ['parser']);
  ctx.service.setSliceState(owner, 'walnut', 'parser', { state: 'dropped', note: 'not needed' });
  ctx.service.setSliceState(owner, 'walnut', 'parser', { state: 'planned', note: 'needed after all' });
  const read = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices.find((slice) => slice.key === 'parser');
  assert.equal(read.state, 'planned');
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)), []);
});

test('reopened: only the owner\'s move off verified; an implemented slice taken back, an agent\'s move and a paused project show none; a done project keeps it', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  addSlices(ctx, ['lexer'], 'none');
  ctx.service.setSliceState(agent('conv-maker'), 'walnut', 'lexer', { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-maker'), 'walnut', 'lexer', { state: 'implemented', commit: 'c'.repeat(40), branch: 'feat/x' });
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'in_progress', note: 'not yet' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)), [], 'not off verified');
  verifiedByAgents(ctx, 'parser');
  ctx.service.setSliceState(owner, 'walnut', 'parser', { state: 'implemented', note: 'check again' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)).map(([key]) => key), ['parser']);
  ctx.service.updateProject(owner, 'walnut', { state: 'done' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)).map(([key]) => key), ['parser'], 'a done project keeps it');
  ctx.service.updateProject(owner, 'walnut', { state: 'paused' });
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)), []);
});

test('reopened: the history read by its order, not its times; an import that set the slice verified clears it', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  verifiedByAgents(ctx, 'parser');
  ctx.service.setSliceState(owner, 'walnut', 'parser', { state: 'implemented', note: 'check again' });
  const sliceId = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices[0].id;
  // A later row with an earlier time (a slow clock) that set the slice verified.
  const last = ctx.db.prepare('SELECT * FROM project_history WHERE slice_id = ? ORDER BY seq DESC LIMIT 1').get(sliceId);
  ctx.db.prepare(`INSERT INTO project_history (project_id, milestone_id, slice_id, at, action, actor_json, before_json, after_json)
    VALUES (?, ?, ?, ?, 'slice.import', ?, ?, ?)`).run(ctx.projectId, last.milestone_id, sliceId, iso(T0 - DAY), JSON.stringify(agent('conv-import')),
    JSON.stringify({ state: 'implemented' }), JSON.stringify({ state: 'verified' }));
  assert.deepEqual(reopenedOf(w.evaluate(ctx.projectId)), []);
});

// ─── verified_before_dependency ──────────────────────────────────────────────

const verifiedAt = (at, extra = {}) => ({ state: 'verified', verified: { at: iso(at) }, ...extra });
const dependencyOf = (result) => result.all.filter((w) => w.kind === 'verified_before_dependency').map((w) => [w.sliceKey, w.text]);

test('verified_before_dependency: a verified slice whose dependency, by id or by key, is not verified; a dropped one, a missing one and a verified chain do not', () => {
  const slices = [
    { state: 'implemented' },
    { state: 'dropped' },
    verifiedAt(T0),
    verifiedAt(T0, { dependsOn: ['slc_1'] }),
    verifiedAt(T0, { dependsOn: ['S1'] }),
    verifiedAt(T0, { dependsOn: ['slc_2', 'slc_99'] }),
    verifiedAt(T0, { dependsOn: ['slc_3', 's4'] }),
    verifiedAt(T0, { dependsOn: ['slc_99'] }),
    { state: 'planned' },
    { state: 'ready' },
    { state: 'in_progress', claimed: { at: iso(T0) } },
    verifiedAt(T0, { dependsOn: ['s9', 'slc_10', 's11', 's3', 'slc_9'] }),
  ];
  const result = warningsOf({ view: view({ slices }), now: T0 });
  assert.deepEqual(dependencyOf(result), [
    ['s4', 'Verified while slices it depends on are not: s1 (implemented).'],
    ['s5', 'Verified while slices it depends on are not: s1 (implemented).'],
    ['s12', 'Verified while slices it depends on are not: s9 (planned), s10 (ready), s11 (in progress).'],
  ]);
  const one = result.all.find((w) => w.sliceKey === 's4');
  assert.equal(one.since, iso(T0));
  assert.equal(one.quiet, undefined, 'told');
  assert.deepEqual(result.bySlice.get('slc_4').map((w) => w.kind), ['verified_before_dependency']);
  assert.equal(verifiedBeforeDependencyText([{ id: 'slc_1', key: 'a', state: 'dropped' }]), 'Verified while slices it depends on are not: a (dropped).');

  // The dependency verified: gone, by id and by key alike.
  const done = slices.map((slice, i) => (i === 0 ? verifiedAt(T0) : slice));
  assert.deepEqual(dependencyOf(warningsOf({ view: view({ slices: done }), now: T0 })).map(([key]) => key), ['s12']);
  // The edge removed: gone.
  const cut = slices.map((slice, i) => (i === 3 || i === 4 ? { ...slice, dependsOn: [] } : slice));
  assert.deepEqual(dependencyOf(warningsOf({ view: view({ slices: cut }), now: T0 })).map(([key]) => key), ['s12']);
  // A dropped dependency next to a planned one: only the planned one is named.
  const mixed = slices.map((slice, i) => (i === 5 ? { ...slice, dependsOn: ['slc_2', 's9'] } : slice));
  assert.deepEqual(dependencyOf(warningsOf({ view: view({ slices: mixed }), now: T0 })).filter(([key]) => key === 's6'), [['s6', 'Verified while slices it depends on are not: s9 (planned).']]);
});

test('verified_before_dependency: across milestones, parked ones on either side; a done project keeps it, a paused one not; the slice taken back has unverified_dependency instead', () => {
  const two = (first, second, { parked = '' } = {}) => ({
    project: { id: 'prj_1', key: 'walnut', state: 'active', staleDays: 3 },
    milestones: [
      { id: 'mil_1', key: 'm1', state: parked === 'm1' ? 'parked' : 'open', slices: [{ id: 'slc_1', key: 'a', dependsOn: [], ...first }] },
      { id: 'mil_2', key: 'm2', state: parked === 'm2' ? 'parked' : 'open', slices: [{ id: 'slc_2', key: 'b', dependsOn: ['slc_1'], ...second }] },
    ],
  });
  const open = { state: 'implemented' };
  for (const parked of ['', 'm1', 'm2']) {
    assert.deepEqual(kinds(warningsOf({ view: two(open, verifiedAt(T0), { parked }), now: T0 })), ['verified_before_dependency:b'], `parked ${parked || 'none'}`);
  }
  const done = two(open, verifiedAt(T0));
  done.project.state = 'done';
  assert.deepEqual(kinds(warningsOf({ view: done, now: T0 })), ['verified_before_dependency:b']);
  const paused = two(open, verifiedAt(T0));
  paused.project.state = 'paused';
  assert.deepEqual(kinds(warningsOf({ view: paused, now: T0 })), []);
  // Taken back to in progress: the old kind, which lets a dropped one pass.
  assert.deepEqual(kinds(warningsOf({ view: two(open, { state: 'in_progress', claimed: { at: iso(T0) } }), now: T0 })), ['unverified_dependency:b']);
  assert.deepEqual(kinds(warningsOf({ view: two({ state: 'dropped' }, { state: 'in_progress', claimed: { at: iso(T0) } }), now: T0 })), []);
  assert.deepEqual(kinds(warningsOf({ view: two(open, { state: 'implemented' }), now: T0 })), []);
  // Since: the later of the verification and a dependency's last move off verified.
  const since = (left) => warningsOf({ view: two(open, verifiedAt(T0)), activity: { leftVerifiedBySlice: new Map([['slc_1', left]]) }, now: T0 + 2 * DAY }).all[0].since;
  assert.equal(since(T0 + DAY), iso(T0 + DAY));
  assert.equal(since(T0 - DAY), iso(T0));
});

test('verified_before_dependency on the relay: raised by the verify, told once, cleared by the dependency\'s verify and by the edge\'s removal; a reopen brings it back from then; dropped says so', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  w.evaluate(ctx.projectId);
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key: 'lexer', title: 'lexer' });
  const lexerId = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices[0].id;
  // One by key, one by id.
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key: 'parser', title: 'parser', dependsOn: ['lexer'] });
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key: 'printer', title: 'printer', dependsOn: [lexerId] });
  for (const key of ['lexer', 'parser', 'printer']) {
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'in_progress' });
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'implemented', commit: 'c'.repeat(40), branch: 'feat/x' });
  }
  const verified = ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'parser', { state: 'verified', checkNote: 'ran it' });
  assert.equal(verified.state, 'verified', 'taken, never refused');
  assert.match(verified.note, /^Verified, but slices it depends on are not verified: lexer \(implemented\)\. The project shows the warning verified_before_dependency on this slice until they are verified or dropped, or the dependency is removed\./);
  ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'printer', { state: 'verified', checkNote: 'ran it' });
  assert.deepEqual(dependencyOf(w.evaluate(ctx.projectId)), [
    ['parser', 'Verified while slices it depends on are not: lexer (implemented).'],
    ['printer', 'Verified while slices it depends on are not: lexer (implemented).'],
  ]);
  // Implemented before: unverified_dependency was told then.
  const told = () => warningEvents(ctx).filter((e) => e.warning === 'verified_before_dependency');
  assert.deepEqual(told().map((e) => e.sliceKey), ['parser', 'printer']);
  w.evaluate(ctx.projectId);
  assert.equal(told().length, 2, 'told once');
  const read = readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings: w });
  assert.deepEqual(read.milestones[0].slices.map((slice) => (slice.warnings || []).map((x) => x.kind).join()), ['', 'verified_before_dependency', 'verified_before_dependency']);
  assert.deepEqual(read.warnings.map((x) => x.sliceKey), ['parser', 'printer']);

  // The dependency verified: gone, with no note on its own verify.
  const lexer = ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'lexer', { state: 'verified', checkNote: 'ran it' });
  assert.equal(lexer.note, undefined);
  assert.deepEqual(dependencyOf(w.evaluate(ctx.projectId)), []);
  ctx.clock.now = T0 + 2 * 60 * 60 * 1000;
  w.evaluate(ctx.projectId);

  // The owner reopens the dependency a day later: back, since then, told anew.
  ctx.clock.now = T0 + DAY;
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'implemented', note: 'the lexer drops a token' });
  const back = w.evaluate(ctx.projectId);
  assert.deepEqual(dependencyOf(back).map(([key]) => key), ['parser', 'printer']);
  assert.equal(back.all.find((x) => x.kind === 'verified_before_dependency').since, iso(T0 + DAY));
  assert.equal(told().length, 4);

  // The edge removed: gone on that slice only.
  ctx.service.editSlice(owner, 'walnut', 'parser', { dependsOn: [] });
  assert.deepEqual(dependencyOf(w.evaluate(ctx.projectId)).map(([key]) => key), ['printer']);

  // The dependency dropped: gone, it will never be verified.
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'dropped', note: 'not needed' });
  assert.deepEqual(dependencyOf(w.evaluate(ctx.projectId)), []);
  // Taken back to planned: back again.
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'planned', note: 'needed after all' });
  assert.deepEqual(dependencyOf(w.evaluate(ctx.projectId)), [['printer', 'Verified while slices it depends on are not: lexer (planned).']]);

  // The verified slice itself taken back: gone.
  ctx.service.setSliceState(owner, 'walnut', 'printer', { state: 'implemented', note: 'check again' });
  assert.deepEqual(dependencyOf(w.evaluate(ctx.projectId)), []);
});

test('the note of a verify names no dropped dependency: none when every open one is dropped, only the planned one next to it', () => {
  const ctx = relay();
  for (const key of ['lexer', 'tokens', 'parser', 'printer']) ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key });
  ctx.service.editSlice(owner, 'walnut', 'parser', { dependsOn: ['lexer'] });
  ctx.service.editSlice(owner, 'walnut', 'printer', { dependsOn: ['lexer', 'tokens'] });
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'dropped', note: 'not needed' });
  for (const key of ['parser', 'printer']) {
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'in_progress' });
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'implemented', commit: 'c'.repeat(40), branch: 'feat/x' });
  }
  const parser = ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'parser', { state: 'verified', checkNote: 'ran it' });
  assert.equal(parser.state, 'verified');
  assert.equal(parser.note, undefined);
  const printer = ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'printer', { state: 'verified', checkNote: 'ran it' });
  assert.match(printer.note, /^Verified, but slices it depends on are not verified: tokens \(planned\)\./);
  assert.deepEqual(dependencyOf(ctx.parts.warnings().evaluate(ctx.projectId)), [['printer', 'Verified while slices it depends on are not: tokens (planned).']]);
});

test('the note of a verify before its dependencies: on the state step and at the top of the answer; none when they are verified, none while the owner decides', () => {
  const ctx = relay();
  for (const key of ['lexer', 'parser', 'printer']) ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key, ...(key === 'lexer' ? {} : { dependsOn: ['lexer'] }) });
  ctx.service.editSlice(owner, 'walnut', 'printer', { ownerVerifies: true });
  for (const key of ['lexer', 'parser', 'printer']) {
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'in_progress' });
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'implemented', commit: 'c'.repeat(40), branch: 'feat/x' });
  }
  const waiting = ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'printer', { state: 'verified', checkNote: 'ran it' });
  assert.equal(waiting.status, 'awaiting_owner');
  assert.equal(waiting.note, undefined);
  const done = [{ step: 'state', ...ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'parser', { state: 'verified', checkNote: 'ran it' }) }];
  const answer = writeAnswer('home', 'update_slice', { state: { projectId: ctx.projectId }, sliceId: done[0].sliceId }, done);
  assert.match(answer.note, /^Verified, but slices it depends on are not verified: lexer \(implemented\)\./);
  assert.equal(answer.done[0].note, answer.note);
  // Not on another state, nor an update_project's answer.
  assert.equal(writeAnswer('home', 'update_slice', { state: {} }, [{ step: 'state', state: 'implemented', note: 'x' }]).note, undefined);
  assert.equal(writeAnswer('home', 'update_project', { state: {} }, [{ step: 'state', state: 'verified', note: 'x' }]).note, undefined);
  const lexer = ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'lexer', { state: 'verified', checkNote: 'ran it' });
  assert.equal(writeAnswer('home', 'update_slice', { state: {} }, [{ step: 'state', ...lexer }]).note, undefined);
});

test('the note of a verify before its dependencies loses no other note: the move\'s own note stays in history, the check note in the verification', () => {
  const ctx = relay();
  for (const key of ['lexer', 'parser', 'printer']) ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key, ...(key === 'lexer' ? {} : { dependsOn: ['lexer'] }) });
  for (const key of ['parser', 'printer']) {
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'in_progress' });
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'implemented', commit: 'c'.repeat(40), branch: 'feat/x' });
  }
  const byAgent = ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'parser', { state: 'verified', checkNote: 'ran it', note: 'lexer next' });
  const byOwner = ctx.service.setSliceState(owner, 'walnut', 'printer', { state: 'verified', checkNote: 'looked at it', note: 'fine for now' });
  const lastRow = (sliceId) => ctx.db.prepare('SELECT * FROM project_history WHERE slice_id = ? ORDER BY seq DESC LIMIT 1').get(sliceId);
  for (const [answer, moveNote, checkNote] of [[byAgent, 'lexer next', 'ran it'], [byOwner, 'fine for now', 'looked at it']]) {
    assert.equal(answer.state, 'verified');
    assert.match(answer.note, /^Verified, but slices it depends on are not verified: lexer \(planned\)\./);
    const row = lastRow(answer.sliceId);
    assert.equal(JSON.parse(row.after_json).note, moveNote);
    const slice = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices.find((item) => item.id === answer.sliceId);
    assert.equal(slice.verified.note, checkNote);
  }
});

test('verified_before_dependency: since follows the last of several moves of a dependency off verified', () => {
  const ctx = relay();
  const w = ctx.parts.warnings();
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key: 'lexer', title: 'lexer' });
  ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key: 'parser', title: 'parser', dependsOn: ['lexer'] });
  for (const key of ['lexer', 'parser']) {
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'in_progress' });
    ctx.service.setSliceState(agent('conv-maker'), 'walnut', key, { state: 'implemented', commit: 'c'.repeat(40), branch: 'feat/x' });
  }
  ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'parser', { state: 'verified', checkNote: 'ran it' });
  ctx.clock.now = T0 + DAY / 2;
  ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'lexer', { state: 'verified', checkNote: 'ran it' });
  ctx.clock.now = T0 + DAY;
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'implemented', note: 'first reopen' });
  ctx.clock.now = T0 + 2 * DAY;
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'verified', checkNote: 'again' });
  assert.deepEqual(dependencyOf(w.evaluate(ctx.projectId)), []);
  ctx.clock.now = T0 + 3 * DAY;
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'in_progress', note: 'second reopen' });
  ctx.clock.now = T0 + 4 * DAY;
  const found = w.evaluate(ctx.projectId).all.filter((x) => x.kind === 'verified_before_dependency');
  assert.deepEqual(found.map((x) => [x.sliceKey, x.since, x.text]), [['parser', iso(T0 + 3 * DAY), 'Verified while slices it depends on are not: lexer (in progress).']]);
});

test('no note at the top for a recheck or an unchanged verify', () => {
  const steps = [
    [{ step: 'state', state: 'verified', rechecked: true, note: 'The commit check is ok now and stored.' }],
    [{ step: 'state', state: 'verified', unchanged: true, note: 'The commit check is still pending: x.' }],
  ];
  for (const done of steps) assert.equal(writeAnswer('home', 'update_slice', { state: {} }, done).note, undefined);
});

test('the note of a verify does not name a dropped dependency', () => {
  const ctx = relay();
  for (const key of ['lexer', 'parser']) ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key, ...(key === 'lexer' ? {} : { dependsOn: ['lexer'] }) });
  ctx.service.setSliceState(owner, 'walnut', 'lexer', { state: 'dropped', note: 'not needed' });
  ctx.service.setSliceState(agent('conv-maker'), 'walnut', 'parser', { state: 'in_progress' });
  ctx.service.setSliceState(agent('conv-maker'), 'walnut', 'parser', { state: 'implemented', commit: 'c'.repeat(40), branch: 'feat/x' });
  const verified = ctx.service.setSliceState(agent('conv-checker'), 'walnut', 'parser', { state: 'verified', checkNote: 'ran it' });
  assert.equal(verified.state, 'verified');
  assert.equal(verified.note, undefined);
});

test('no "Verified, but" note on a move to another state, its dependencies open', () => {
  const ctx = relay();
  for (const key of ['lexer', 'parser']) ctx.service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key, ...(key === 'lexer' ? {} : { dependsOn: ['lexer'] }) });
  for (const state of ['in_progress', 'implemented']) {
    const moved = ctx.service.setSliceState(agent('conv-maker'), 'walnut', 'parser', { state, ...(state === 'implemented' ? { commit: 'c'.repeat(40), branch: 'feat/x' } : {}) });
    assert.equal(moved.state, state);
    assert.equal(moved.note, undefined, state);
  }
});

// ─── usage_unattributed ──────────────────────────────────────────────────────

const usageOf = (result) => result.all.filter((w) => w.kind === USAGE_WARNING_KIND);

test('usage_unattributed on the home: after its pull a paired relay\'s link to a slice or a project it does not know warns once for the project; a good link warns of nothing; gone when the relay answers without it', () => {
  const ctx = relay();
  addSlices(ctx, ['parser'], 'planned');
  ctx.service.createProject(owner, { key: 'hazel', name: 'Hazel' });
  const hazelId = ctx.service.readProject('hazel', { historyLimit: 0 }).project.id;
  const parserId = ctx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].slices[0].id;
  const w = ctx.parts.warnings();
  const seenAt = iso(T0);
  const since = iso(T0 - DAY);
  assert.deepEqual(usageOf(w.evaluate(ctx.projectId)), []);
  // A good link, stored unchecked on the paired relay: the home knows the project and the slice.
  w.notePaired(ctx.projectId, [{ relayId: 'relay-b', seenAt, sessions: [], usageLinks: [
    { projectId: ctx.projectId, sliceId: parserId, sessions: 1, turns: 4, since },
    { projectId: ctx.projectId, sessions: 1, turns: 1, since },
    { projectId: hazelId, sessions: 1, turns: 2, since },
  ] }]);
  assert.deepEqual(usageOf(w.evaluate(ctx.projectId)), []);
  // A slice the project does not have, and a project this relay does not keep.
  w.notePaired(ctx.projectId, [{ relayId: 'relay-b', seenAt, sessions: [], usageLinks: [
    { projectId: ctx.projectId, sliceId: 'slc_typo', sessions: 1, turns: 3, since },
    { projectId: 'prj_typo', sessions: 2, turns: 1, since: iso(T0 - 2 * DAY) },
    { projectId: ctx.projectId, sliceId: parserId, sessions: 1, turns: 4, since },
  ] }]);
  const result = w.evaluate(ctx.projectId);
  assert.deepEqual(usageOf(result), [{
    kind: USAGE_WARNING_KIND,
    since: iso(T0 - 2 * DAY),
    text: `Usage on paired relays is booked under project links that are not checked or not known: project ${ctx.projectId}, slice slc_typo: 3 turns on relay relay-b (${E.sliceNotFound}); project prj_typo: 1 turn on relay relay-b (${E.notFound}).`,
  }]);
  assert.deepEqual(result.project, usageOf(result), 'a warning of the project, on no slice');
  // The read lists it; the relay tells it once.
  const read = readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings: w });
  assert.deepEqual(read.warnings.map((warning) => warning.kind), [USAGE_WARNING_KIND]);
  assert.equal(warningEvents(ctx).filter((event) => JSON.stringify(event).includes(USAGE_WARNING_KIND)).length, 1);
  w.evaluate(ctx.projectId);
  assert.equal(warningEvents(ctx).filter((event) => JSON.stringify(event).includes(USAGE_WARNING_KIND)).length, 1);
  // The link is checked or corrected there: the next answer lists it no more.
  w.notePaired(ctx.projectId, [{ relayId: 'relay-b', seenAt, sessions: [] }]);
  assert.deepEqual(usageOf(w.evaluate(ctx.projectId)), []);
  assert.deepEqual(readAction(ctx.service, 'read_project', { project: 'walnut' }, { warnings: w }).warnings, []);
});

test('usage_unattributed: none for a draft, an archived or a moving project; a paused and a done project keep it', () => {
  const activity = { usageLinks: [{ projectId: 'prj_1', sliceId: 'slc_typo', turns: 2, sessions: 1, code: E.sliceNotFound, relayId: 'relay-b' }] };
  for (const [options, shown] of [[{ state: 'active' }, true], [{ state: 'paused' }, true], [{ state: 'done' }, true], [{ state: 'draft' }, false], [{ archived: true }, false], [{ moving: true }, false]]) {
    const result = warningsOf({ view: view(options), now: T0, activity });
    assert.equal(result.all.some((w) => w.kind === USAGE_WARNING_KIND), shown, JSON.stringify(options));
  }
});

test('the docs list exactly the warning kinds of the code', () => {
  const listed = (region) => {
    let flat = region;
    while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, '');
    return flat.split(/,|\band\b/).map((part) => part.trim()).filter(Boolean).sort();
  };
  const between = (whole, from, to) => {
    const start = whole.indexOf(from);
    assert.ok(start >= 0, from);
    const end = whole.indexOf(to, start + from.length);
    assert.ok(end > start, to);
    return whole.slice(start + from.length, end);
  };
  const kindsSorted = [...WARNING_KINDS].sort();
  assert.deepEqual(listed(between(REMOTE_RELAY_TOOL_DESCRIPTION, 'a slice that has any lists its own): ', '; and usage')), kindsSorted, 'the tool description');
  const tools = readFileSync(new URL('../relay-tools.md', import.meta.url), 'utf8');
  assert.deepEqual(listed(between(tools, 'a slice that has any lists its own): ', '. A paused project')), kindsSorted, 'server/relay-tools.md');
  const guide = readFileSync(new URL('../../docs/agents-together.md', import.meta.url), 'utf8');
  const bullets = between(guide, 'The kinds:\n', '\n\n').match(/^- `([a-z_]+)`:/gm).map((line) => line.slice(3, line.indexOf('`', 3))).sort();
  assert.deepEqual(bullets, kindsSorted, 'docs/agents-together.md');
});

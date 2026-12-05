import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { RELAY_EVENT_LEAD } from '../../shared/relay-events.mjs';
import { buildRelayScheduleMessageText } from '../../shared/relay-schedules.mjs';
import { createProjectParts } from './project-tool.mjs';
import { readAction } from './project-peer.mjs';
import {
  WARNINGS_EVENTS_MAX,
  WARNINGS_HOLD_DOWN_MS,
  WARNINGS_SWEEP_EVERY_MS,
  WARNINGS_SWEEP_FIRST_MS,
  WARNINGS_TOLD_BYTES_MAX,
  WARNINGS_TOLD_KEYS_MAX,
  WARNINGS_TOLD_PROJECTS_MAX,
  WARNINGS_TOLD_SETTING,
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

test('commit_check: a verified slice\'s pending, missing or not_on_target check, only with a repo; a pending one is told after an hour', () => {
  const repo = { url: 'https://example.com/demo.git', branch: 'main' };
  const verified = (commitCheck, checkedAt = iso(T0)) => ({ state: 'verified', commitCheck, commitCheckedAt: checkedAt, verified: { at: iso(T0), check: { result: commitCheck, checkedAt } } });
  assert.deepEqual(kinds(warningsOf({ view: view({ repo, slices: [verified('missing'), verified('not_on_target'), verified('ok')] }), now: T0 })), ['commit_check:s1', 'commit_check:s2']);
  assert.deepEqual(kinds(warningsOf({ view: view({ slices: [verified('missing')] }), now: T0 })), []);
  const early = warningsOf({ view: view({ repo, slices: [verified('pending')] }), now: T0 + 60 * 60 * 1000 - 1 });
  assert.equal(early.all[0].quiet, true);
  const late = warningsOf({ view: view({ repo, slices: [verified('pending')] }), now: T0 + 60 * 60 * 1000 });
  assert.equal(late.all[0].quiet, undefined);
  // A verification waiting on the owner whose evidence check is pending.
  const waiting = view({ repo, slices: [{ state: 'implemented', implemented: { at: iso(T0) }, awaitingOwner: true }] });
  const pending = [{ sliceId: 'slc_1', evidence: { check: { result: 'pending', checkedAt: iso(T0) } } }];
  assert.deepEqual(kinds(warningsOf({ view: waiting, pending, now: T0 })), ['commit_check:s1']);
  assert.deepEqual(kinds(warningsOf({ view: waiting, pending: [{ sliceId: 'slc_1', evidence: { check: { result: 'missing' } } }], now: T0 })), []);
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

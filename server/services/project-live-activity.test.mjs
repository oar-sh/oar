import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PROJECTS_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { asAgent, asOwner, asPeer } from './relay-principal-test-harness.mjs';
import {
  LIVE_ACTIVITY_ENTRY_FIELDS,
  LIVE_ACTIVITY_LIMITS,
  cleanLiveEntry,
  createProjectLiveActivity,
} from './project-live-activity.mjs';
import { createProjectService } from './project-service.mjs';

// The home's side of a project's live activity: what a paired relay may
// send, what is kept of it, when it goes stale, and how the page and
// read_project see it. The clock is the test's; nothing waits.

const HOME = 'relay-fixture-home';
const A_ID = 'relay-fixture-a';
const B_ID = 'relay-fixture-b';
const ENTRY_A = { id: 'rr-a', relayId: A_ID, name: 'relay A', url: 'https://relay-a.example.test', epoch: 1, permission: 'read' };
const ENTRY_B = { id: 'rr-b', relayId: B_ID, name: 'relay B', url: 'https://relay-b.example.test', epoch: 1, permission: 'full' };
const OWNER = { kind: 'person' };
const T0 = Date.parse('2026-12-20T09:00:00.000Z');
const AT = new Date(T0).toISOString();

function createClock() {
  let clock = T0;
  const timers = [];
  return {
    now: () => clock,
    setTimer(fn, ms) {
      const timer = { fn, at: clock + ms, done: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.done = true;
    },
    pending: () => timers.filter((timer) => !timer.done).map((timer) => timer.at - clock),
    advance(ms) {
      const until = clock + ms;
      for (;;) {
        const next = timers.filter((timer) => !timer.done && timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        clock = Math.max(clock, next.at);
        next.done = true;
        next.fn();
      }
      clock = until;
    },
  };
}

/**
 * The home with project "garden" (milestone m1: soil, seeds; m2: gravel), a
 * draft "sketch", an archived "shed", its own session conv-home, and relays
 * A and B paired.
 */
function setup({ limits = LIVE_ACTIVITY_LIMITS } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('conv-home', 'Home session', AT, AT);
  const service = createProjectService({ db, selfRelayId: HOME, now: () => T0, logger: { log() {}, warn() {} } });
  service.createProject(OWNER, { key: 'garden', name: 'Garden' });
  service.addMilestone(OWNER, 'garden', { key: 'm1', title: 'Beds' });
  service.addMilestone(OWNER, 'garden', { key: 'm2', title: 'Paths' });
  service.addSlice(OWNER, 'garden', { milestone: 'm1', key: 'soil', title: 'Soil' });
  service.addSlice(OWNER, 'garden', { milestone: 'm1', key: 'seeds', title: 'Seeds' });
  service.addSlice(OWNER, 'garden', { milestone: 'm2', key: 'gravel', title: 'Gravel' });
  service.createProject(OWNER, { key: 'sketch', name: 'Sketch', state: 'draft' });
  service.addMilestone(OWNER, 'sketch', { key: 'm1', title: 'First' });
  service.createProject(OWNER, { key: 'shed', name: 'Shed' });
  service.addMilestone(OWNER, 'shed', { key: 'm1', title: 'First' });
  service.updateProject(OWNER, 'shed', { archived: true });
  const view = (key = 'garden') => service.readProject(key, { historyLimit: 0 });
  const garden = view();
  const ids = {
    garden: garden.project.id,
    m1: garden.milestones[0].id,
    m2: garden.milestones[1].id,
    soil: garden.milestones[0].slices[0].id,
    seeds: garden.milestones[0].slices[1].id,
    gravel: garden.milestones[1].slices[0].id,
    sketch: view('sketch').project.id,
    sketchM1: view('sketch').milestones[0].id,
    shed: view('shed').project.id,
    shedM1: view('shed').milestones[0].id,
  };
  const clock = createClock();
  const state = { inbound: true, entries: new Map([[ENTRY_A.id, { ...ENTRY_A }], [ENTRY_B.id, { ...ENTRY_B }]]) };
  const relays = {
    get: (id) => state.entries.get(id) || null,
    list: () => [...state.entries.values()],
    getSelfSettings: () => ({ inboundEnabled: state.inbound }),
  };
  const told = [];
  const parts = {
    service: () => service,
    selfRelayId: () => HOME,
    hasConversation: (id) => !!db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(id),
    emit: (event, payload) => told.push([event, payload.projectId]),
  };
  const live = createProjectLiveActivity({
    parts,
    relays,
    relayNameOf: (relayId) => [...state.entries.values()].find((entry) => entry.relayId === relayId)?.name || '',
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    limits,
  });
  const entry = (extra = {}) => ({
    sessionId: 'conv-a-1', rootId: 'conv-a-1', relayId: A_ID, projectId: ids.garden, sliceId: ids.soil, milestoneId: null,
    role: 'helper', model: 'model-x', state: 'working', lastActivityAt: AT, ...extra,
  });
  const fromA = (list) => live.takeFrom(asPeer({ headers: {} }, ENTRY_A), list);
  const fromB = (list) => live.takeFrom(asPeer({ headers: {} }, ENTRY_B), list);
  const shown = () => live.attach(view());
  const sliceOf = (key) => shown().milestones.flatMap((milestone) => milestone.slices).find((slice) => slice.key === key);
  return { db, service, view, ids, clock, state, told, live, entry, fromA, fromB, shown, sliceOf };
}

test('an entry of a paired relay is kept and shown on its slice: session, root, relay, role, model, state and time; the pages are told once', () => {
  const s = setup();
  assert.deepEqual(s.fromA([s.entry()]), { accepted: 1, refused: [] });
  assert.deepEqual(s.sliceOf('soil').activity, [{
    session: 'conv-a-1', root: 'conv-a-1', relayId: A_ID, relay: 'relay A', role: 'helper', model: 'model-x', state: 'working', lastActivityAt: AT,
  }]);
  assert.equal(s.sliceOf('seeds').activity, undefined, 'no block on a slice nobody works on');
  assert.equal(s.shown().milestones[0].agentsActive, 1);
  assert.equal(s.shown().milestones[1].agentsActive, undefined);
  assert.deepEqual(s.told, [[PROJECTS_CHANGED_EVENT, s.ids.garden]]);

  // The same again (a heartbeat): kept, the pages are not told.
  assert.equal(s.fromA([s.entry()]).accepted, 1);
  assert.equal(s.told.length, 1);
  // A change of state tells them.
  s.fromA([s.entry({ state: 'waiting' })]);
  assert.equal(s.sliceOf('soil').activity[0].state, 'waiting');
  assert.equal(s.told.length, 2);
});

test('without any entry the view comes back as it is', () => {
  const s = setup();
  const view = s.view();
  assert.equal(s.live.attach(view), view);
});

test('stale after 2 minutes without news, shown as stale and not counted as active; news makes it fresh; forgotten after forgetMs', () => {
  const s = setup();
  assert.equal(LIVE_ACTIVITY_LIMITS.staleMs, 120_000);
  s.fromA([s.entry()]);
  assert.deepEqual(s.clock.pending(), [LIVE_ACTIVITY_LIMITS.staleMs], 'a timer at the moment it goes stale');
  s.clock.advance(LIVE_ACTIVITY_LIMITS.staleMs - 1);
  assert.equal(s.sliceOf('soil').activity[0].state, 'working');
  assert.equal(s.told.length, 1);
  s.clock.advance(1);
  assert.equal(s.sliceOf('soil').activity[0].state, 'stale');
  assert.equal(s.shown().milestones[0].agentsActive, undefined, 'a stale session is not active');
  assert.deepEqual(s.told.at(-1), [PROJECTS_CHANGED_EVENT, s.ids.garden], 'the pages hear it went stale');
  assert.equal(s.told.length, 2);

  s.fromA([s.entry()]);
  assert.equal(s.sliceOf('soil').activity[0].state, 'working');
  assert.equal(s.told.length, 3, 'and that it is back');

  s.clock.advance(LIVE_ACTIVITY_LIMITS.forgetMs);
  assert.equal(s.live.size(), 0);
  assert.equal(s.sliceOf('soil').activity, undefined);
  assert.deepEqual(s.clock.pending(), [], 'no timer without entries');
});

test('an idle entry removes the session: the final entry of one that ended', () => {
  const s = setup();
  s.fromA([s.entry()]);
  assert.deepEqual(s.fromA([s.entry({ state: 'idle' })]), { accepted: 1, refused: [] });
  assert.equal(s.live.size(), 0);
  assert.equal(s.sliceOf('soil').activity, undefined);
  assert.equal(s.told.length, 2);
  // Idle for a session that was never told: taken, nothing kept.
  assert.deepEqual(s.fromA([s.entry({ sessionId: 'conv-a-9', state: 'idle' })]), { accepted: 1, refused: [] });
  assert.equal(s.live.size(), 0);
});

test('a milestone-linked session shows on the milestone; several sessions on a slice are listed, working first; a step names itself', () => {
  const s = setup();
  s.fromA([
    s.entry({ sessionId: 'conv-a-lead', rootId: 'conv-a-lead', sliceId: null, milestoneId: s.ids.m1, role: 'orchestrator' }),
    s.entry({ sessionId: 'conv-a-wait', state: 'waiting' }),
    s.entry({ sessionId: 'conv-a-step', role: 'implement', step: 'implement' }),
  ]);
  const [m1, m2] = s.shown().milestones;
  assert.deepEqual(m1.activity.map((row) => [row.session, row.role, row.state]), [['conv-a-lead', 'orchestrator', 'working']]);
  assert.equal(m1.agentsActive, 3, 'its own and its slices\'');
  assert.equal(m2.activity, undefined);
  assert.deepEqual(m1.slices[0].activity.map((row) => [row.session, row.state, row.step || null]), [['conv-a-step', 'working', 'implement'], ['conv-a-wait', 'waiting', null]]);
});

test('a session the slice\'s records know as implementer or checker shows with that role, by the root of its chain', () => {
  const s = setup();
  s.fromA([s.entry({ sessionId: 'conv-a-2', rootId: 'conv-a-1' })]);
  const view = s.view();
  view.milestones[0].slices[0] = { ...view.milestones[0].slices[0], contributors: [{ relayId: A_ID, conversationId: 'conv-a-1', role: 'implementer' }] };
  assert.equal(s.live.attach(view).milestones[0].slices[0].activity[0].role, 'implementer');
  view.milestones[0].slices[0].contributors = [{ relayId: B_ID, conversationId: 'conv-a-1', role: 'checker' }];
  assert.equal(s.live.attach(view).milestones[0].slices[0].activity[0].role, 'helper', 'another relay\'s record is not this session');
});

test('permissions: only the paired relay behind the key, while the inbound switch is on and the pairing is not held', () => {
  const s = setup();
  // The owner, an agent of this relay and nobody are not a paired relay.
  for (const req of [asOwner({ headers: {} }), asAgent({ headers: {} }, 'conv-home'), { headers: {} }]) {
    assert.deepEqual(s.live.takeFrom(req, [s.entry()]), { accepted: 0, refused: [{ reason: 'pairing' }] });
  }
  // A key of a pairing that is gone, re-keyed or held.
  assert.deepEqual(s.live.takeFrom(asPeer({ headers: {} }, { ...ENTRY_A, id: 'rr-gone' }), [s.entry()]).refused, [{ reason: 'pairing' }]);
  assert.deepEqual(s.live.takeFrom(asPeer({ headers: {} }, { ...ENTRY_A, epoch: 7 }), [s.entry()]).refused, [{ reason: 'pairing' }]);
  s.state.entries.get(ENTRY_A.id).identityHold = { since: AT };
  assert.deepEqual(s.fromA([s.entry()]).refused, [{ reason: 'pairing' }]);
  delete s.state.entries.get(ENTRY_A.id).identityHold;
  // The switch for other relays' agents is off: this relay shares nothing.
  s.state.inbound = false;
  assert.deepEqual(s.fromA([s.entry()]), { accepted: 0, refused: [{ reason: 'permission' }] });
  assert.equal(s.live.size(), 0, 'nothing of it is kept');
  s.state.inbound = true;
  assert.equal(s.fromA([s.entry()]).accepted, 1);
});

test('a forged relay id, another relay\'s session and a project that is not shared are refused, each with its reason', () => {
  const s = setup();
  // Relay A names relay B, or the home, as the sender.
  assert.deepEqual(s.fromA([s.entry({ relayId: B_ID })]), { accepted: 0, refused: [{ session: 'conv-a-1', reason: 'relay' }] });
  assert.deepEqual(s.fromA([s.entry({ relayId: HOME })]).refused, [{ session: 'conv-a-1', reason: 'relay' }]);
  // A session of the home itself.
  assert.deepEqual(s.fromA([s.entry({ sessionId: 'conv-home' })]).refused, [{ session: 'conv-home', reason: 'session' }]);
  // A session relay B holds: relay A can neither take it over nor end it.
  assert.equal(s.fromB([s.entry({ sessionId: 'conv-b-1', relayId: B_ID })]).accepted, 1);
  assert.deepEqual(s.fromA([s.entry({ sessionId: 'conv-b-1' })]).refused, [{ session: 'conv-b-1', reason: 'session' }]);
  assert.deepEqual(s.fromA([s.entry({ sessionId: 'conv-b-1', state: 'idle' })]).refused, [{ session: 'conv-b-1', reason: 'session' }]);
  assert.deepEqual(s.sliceOf('soil').activity.map((row) => [row.session, row.relayId]), [['conv-b-1', B_ID]]);
  // A project that is not kept here, a draft, an archived one.
  assert.deepEqual(s.fromA([s.entry({ projectId: 'prj_nowhere' })]).refused, [{ session: 'conv-a-1', reason: 'project' }]);
  assert.deepEqual(s.fromA([s.entry({ projectId: 'garden' })]).refused, [{ session: 'conv-a-1', reason: 'project' }], 'by id only, never by key');
  assert.deepEqual(s.fromA([s.entry({ projectId: s.ids.sketch, sliceId: null, milestoneId: s.ids.sketchM1 })]).refused, [{ session: 'conv-a-1', reason: 'project' }]);
  assert.deepEqual(s.fromA([s.entry({ projectId: s.ids.shed, sliceId: null, milestoneId: s.ids.shedM1 })]).refused, [{ session: 'conv-a-1', reason: 'project' }]);
  // A slice or milestone of another project.
  assert.deepEqual(s.fromA([s.entry({ sliceId: 'slc_nowhere' })]).refused, [{ session: 'conv-a-1', reason: 'slice' }]);
  assert.deepEqual(s.fromA([s.entry({ sliceId: null, milestoneId: s.ids.sketchM1 })]).refused, [{ session: 'conv-a-1', reason: 'milestone' }]);
  assert.equal(s.live.size(), 1, 'only relay B\'s entry is kept');
});

test('the home\'s own sessions: taken from its own sender only for conversations it has, and shown as here', () => {
  const s = setup();
  assert.deepEqual(s.live.takeOwn([s.entry({ sessionId: 'conv-home', rootId: 'conv-home', relayId: HOME })]), { accepted: 1, refused: [] });
  assert.deepEqual(s.live.takeOwn([s.entry({ sessionId: 'conv-elsewhere', relayId: HOME })]).refused, [{ session: 'conv-elsewhere', reason: 'session' }]);
  assert.deepEqual(s.live.takeOwn([s.entry({ sessionId: 'conv-home', relayId: A_ID })]).refused, [{ session: 'conv-home', reason: 'relay' }]);
  const row = s.sliceOf('soil').activity[0];
  assert.deepEqual([row.session, row.relayId, row.here], ['conv-home', HOME, true]);
});

test('an entry carries no content: its fields are ids, role, model, state and time, and anything else a relay sends is dropped', () => {
  assert.deepEqual([...LIVE_ACTIVITY_ENTRY_FIELDS], ['sessionId', 'rootId', 'relayId', 'projectId', 'sliceId', 'milestoneId', 'role', 'step', 'model', 'state', 'lastActivityAt']);
  for (const field of ['title', 'text', 'prompt', 'reply', 'cwd', 'path', 'workspace', 'output', 'tool', 'summary', 'note']) {
    assert.equal(LIVE_ACTIVITY_ENTRY_FIELDS.includes(field), false, field);
  }
  const s = setup();
  const loud = s.entry({ title: 'Secret plan', prompt: 'do the thing', cwd: '/home/dev/garden', reply: 'done', toolOutput: 'ls -la', extra: { nested: 'x' } });
  const { entry } = cleanLiveEntry(loud);
  assert.deepEqual(Object.keys(entry).sort(), LIVE_ACTIVITY_ENTRY_FIELDS.filter((field) => field !== 'step').sort());
  s.fromA([loud]);
  const kept = JSON.stringify([s.live.ofProject(s.ids.garden), s.shown()]);
  for (const leak of ['Secret plan', 'do the thing', '/home/dev/garden', 'ls -la', 'nested']) assert.equal(kept.includes(leak), false, leak);
});

test('bounds on an entry: every field has a length, a role or model is one line of text, a state is one of three, a slice or a milestone and not both', () => {
  const s = setup();
  const L = LIVE_ACTIVITY_LIMITS;
  const refusal = (extra) => cleanLiveEntry(s.entry(extra)).refused;
  assert.equal(refusal({ sessionId: 'x'.repeat(L.idMax + 1) }), 'too_long');
  assert.equal(refusal({ projectId: 'x'.repeat(L.idMax + 1) }), 'too_long');
  assert.equal(refusal({ role: 'x'.repeat(L.roleMax + 1) }), 'too_long');
  assert.equal(refusal({ step: 'x'.repeat(L.roleMax + 1) }), 'too_long');
  assert.equal(refusal({ model: 'x'.repeat(L.modelMax + 1) }), 'too_long');
  assert.equal(refusal({ lastActivityAt: 'x'.repeat(L.timeMax + 1) }), 'too_long');
  assert.equal(cleanLiveEntry(s.entry({ role: 'x'.repeat(L.roleMax), model: 'x'.repeat(L.modelMax) })).refused, undefined, 'at the limit: taken');
  assert.equal(refusal({ model: 'two\nlines' }), 'invalid');
  assert.equal(refusal({ role: 'a\u0000b' }), 'invalid');
  assert.equal(refusal({ state: 'thinking' }), 'invalid');
  assert.equal(refusal({ state: 'stale' }), 'invalid', 'stale is the home\'s word, not a relay\'s');
  assert.equal(refusal({ sessionId: '' }), 'invalid');
  assert.equal(refusal({ sessionId: 7 }), 'invalid');
  assert.equal(refusal({ model: { name: 'x' } }), 'invalid');
  assert.equal(refusal({ milestoneId: s.ids.m1 }), 'invalid', 'a slice and a milestone');
  assert.equal(refusal({ sliceId: null }), 'invalid', 'neither');
  assert.equal(cleanLiveEntry('entry').refused, 'invalid');
  assert.equal(cleanLiveEntry(null).refused, 'invalid');
  assert.equal(cleanLiveEntry(s.entry({ lastActivityAt: 'yesterday' })).entry.lastActivityAt, null, 'a time that is none is left out');
  assert.deepEqual(s.fromA([s.entry({ model: 'x'.repeat(L.modelMax + 1) })]), { accepted: 0, refused: [{ session: 'conv-a-1', reason: 'too_long' }] });
});

test('bounds on the count: one push, one relay and all relays together; the refusals of one answer are capped', () => {
  const limits = { ...LIVE_ACTIVITY_LIMITS, pushMax: 4, perRelayMax: 5, totalMax: 7, refusedMax: 3 };
  const s = setup({ limits });
  const many = (relayId, from, count) => Array.from({ length: count }, (_, index) => s.entry({ sessionId: `conv-${relayId}-${from + index}`, rootId: '', relayId }));
  // One push: the entries past pushMax are refused.
  const first = s.fromA(many(A_ID, 0, 9));
  assert.equal(first.accepted, 4);
  assert.deepEqual(first.refused, Array.from({ length: 3 }, (_, index) => ({ session: `conv-${A_ID}-${4 + index}`, reason: 'too_many' })), 'three of the five refusals are listed');
  // One relay: full at perRelayMax; a session it holds already still updates.
  const second = s.fromA(many(A_ID, 4, 3));
  assert.equal(second.accepted, 1);
  assert.deepEqual(second.refused.map((row) => row.reason), ['full', 'full']);
  assert.equal(s.fromA([s.entry({ sessionId: `conv-${A_ID}-0`, state: 'waiting' })]).accepted, 1);
  // All relays together: full at totalMax.
  const third = s.fromB(many(B_ID, 0, 4));
  assert.equal(third.accepted, 2);
  assert.deepEqual(third.refused.map((row) => row.reason), ['full', 'full']);
  assert.equal(s.live.size(), 7);
  // An idle entry makes room.
  s.fromA([s.entry({ sessionId: `conv-${A_ID}-0`, state: 'idle' })]);
  assert.equal(s.fromB(many(B_ID, 2, 1)).accepted, 1);
  assert.equal(s.live.takeFrom(asPeer({ headers: {} }, ENTRY_A), 'not a list').accepted, 0);
});

test('the entries of a relay that is no longer paired are not shown', () => {
  const s = setup();
  s.fromA([s.entry()]);
  s.fromB([s.entry({ sessionId: 'conv-b-1', relayId: B_ID, sliceId: s.ids.seeds })]);
  s.state.entries.delete(ENTRY_A.id);
  assert.equal(s.sliceOf('soil').activity, undefined);
  assert.equal(s.sliceOf('seeds').activity.length, 1);
});

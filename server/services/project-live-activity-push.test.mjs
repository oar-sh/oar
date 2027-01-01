import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { LIVE_ACTIVITY_ENTRY_FIELDS, LIVE_ACTIVITY_FIELD, LIVE_ACTIVITY_LIMITS } from './project-live-activity.mjs';
import { LIVE_PUSH_TIMES, createProjectLivePush } from './project-live-activity-push.mjs';

// The sending side of a project's live activity: an entry for each change
// of state of a linked session, a heartbeat while it is not idle, a last
// idle entry when it ends, and nothing to a relay that is not shared with.
// The clock is the test's; the fetch to the home is a fake.

const SELF = 'relay-fixture-a';
const HOME = 'relay-fixture-home';
const HOME_ENTRY = { id: 'rr-home', relayId: HOME, name: 'relay B', url: 'https://relay-b.example.test', permission: 'read' };
const T0 = Date.parse('2026-12-20T09:00:00.000Z');
const AT = new Date(T0).toISOString();
const PROJECT = 'prj_garden';
const SLICE = 'slc_soil';
const MILESTONE = 'mst_beds';

/**
 * Relay A with sessions linked to a project relay B keeps. `states` says
 * what each session does now; `fetched` lists the fetches the sender asked
 * the link service for (the pairing's id); `deliver()` plays one fetch: the
 * body the rider gives and the home's answer to it.
 */
function setup({ home = HOME, pairings = [HOME_ENTRY], selfRelayId = () => SELF } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = T0;
  const world = { inbound: true, pairings: pairings.map((entry) => ({ ...entry })), states: new Map(), fetched: [], own: [] };
  const push = createProjectLivePush({
    db,
    selfRelayId,
    relays: { list: () => world.pairings, getSelfSettings: () => ({ inboundEnabled: world.inbound }) },
    links: () => ({ fetchNow: async (entryId) => { world.fetched.push(entryId); } }),
    store: () => ({ takeOwn: (list) => { world.own.push(list); return { accepted: list.length, refused: [] }; } }),
    stateOf: (id) => world.states.get(id) || 'idle',
    now: () => clock,
    setTimer: () => null,
    clearTimer: () => {},
    logger: { log() {}, warn() {} },
  });
  const session = (id, { slice = SLICE, milestone = null, homeRelayId = home, model = 'model-x', from = null, state = 'working', step = null } = {}) => {
    db.prepare('INSERT INTO conversations (id, title, preferred_model, created_at, updated_at, compacted_from) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, 'Private title', model, AT, AT, from);
    if (from) db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run(id, from);
    const ref = { homeRelayId, projectId: PROJECT, sliceId: slice, ...(milestone ? { milestoneId: milestone } : {}), setAt: AT };
    db.prepare(`UPDATE conversations SET project_ref_json = ? WHERE id = ?`).run(JSON.stringify(ref), id);
    if (step) db.prepare('UPDATE conversations SET pipeline_ref_json = ? WHERE id = ?').run(JSON.stringify({ pipelineId: 'pl_1', runId: 'run_1', run: 1, stepId: 'stp_1', segment: step }), id);
    world.states.set(id, state);
  };
  // One fetch to the home: `answer(list)` is its reply (null: the fetch failed).
  const deliver = (answer = (list) => ({ ok: true, [LIVE_ACTIVITY_FIELD]: { accepted: list.length, refused: [] } }), entryId = HOME_ENTRY.id) => {
    const body = push.rider.body(entryId);
    if (!body) return null;
    const list = body[LIVE_ACTIVITY_FIELD];
    push.rider.done(entryId, answer(list));
    return list;
  };
  const advance = (ms) => { clock += ms; };
  const round = () => {
    push.tick();
    return deliver();
  };
  return { db, world, push, session, deliver, advance, round };
}

const brief = (list) => (list || []).map((entry) => [entry.sessionId, entry.state]);

test('each change of state is sent once: working, waiting on a card, working again, then one idle entry', () => {
  const s = setup();
  s.session('conv-1');
  assert.deepEqual(s.round(), [{
    sessionId: 'conv-1', rootId: 'conv-1', relayId: SELF, projectId: PROJECT, sliceId: SLICE, milestoneId: null,
    role: 'helper', model: 'model-x', state: 'working', lastActivityAt: AT,
  }]);
  assert.deepEqual(s.world.fetched, [HOME_ENTRY.id], 'the change asks for a fetch at once');
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.equal(s.round(), null, 'nothing new: nothing sent');
  assert.equal(s.world.fetched.length, 1);

  s.world.states.set('conv-1', 'waiting');
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.deepEqual(brief(s.round()), [['conv-1', 'waiting']]);
  s.world.states.set('conv-1', 'working');
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.deepEqual(brief(s.round()), [['conv-1', 'working']]);
  s.world.states.set('conv-1', 'idle');
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.deepEqual(brief(s.round()), [['conv-1', 'idle']]);
  s.advance(LIVE_PUSH_TIMES.heartbeatMs * 3);
  assert.equal(s.round(), null, 'idle is said once');
  assert.equal(s.world.fetched.length, 4);
});

test('a session that is idle and was never sent is not sent at all', () => {
  const s = setup();
  s.session('conv-quiet', { state: 'idle' });
  assert.equal(s.round(), null);
  assert.deepEqual(s.world.fetched, []);
});

test('a heartbeat while a session works: again every heartbeatMs, so the home never sees it stale', () => {
  const s = setup();
  assert.ok(LIVE_PUSH_TIMES.heartbeatMs + LIVE_PUSH_TIMES.retryMs + LIVE_PUSH_TIMES.tickMs < LIVE_ACTIVITY_LIMITS.staleMs, 'a heartbeat and one failed fetch fit into the stale time');
  s.session('conv-1');
  assert.equal(s.round().length, 1);
  s.advance(LIVE_PUSH_TIMES.heartbeatMs - 1);
  assert.equal(s.round(), null);
  s.advance(1);
  assert.deepEqual(brief(s.round()), [['conv-1', 'working']]);
});

test('the final idle entry: a session that ended, was archived, deleted, compacted or unlinked', () => {
  const ends = {
    archived: (db) => db.prepare("UPDATE conversations SET archived = 1 WHERE id = 'conv-1'").run(),
    deleted: (db) => db.prepare("UPDATE conversations SET status = 'deleted' WHERE id = 'conv-1'").run(),
    removed: (db) => db.prepare("DELETE FROM conversations WHERE id = 'conv-1'").run(),
    unlinked: (db) => db.prepare(`UPDATE conversations SET project_ref_json = NULL WHERE id = 'conv-1'`).run(),
  };
  for (const [name, end] of Object.entries(ends)) {
    const s = setup();
    s.session('conv-1');
    s.round();
    end(s.db);
    s.advance(LIVE_PUSH_TIMES.tickMs);
    const last = s.round();
    assert.deepEqual(brief(last), [['conv-1', 'idle']], name);
    assert.deepEqual([last[0].projectId, last[0].sliceId, last[0].relayId], [PROJECT, SLICE, SELF], name);
    s.advance(LIVE_PUSH_TIMES.tickMs);
    assert.equal(s.round(), null, `${name}: once`);
  }

  // Compacted: the old session ends, the new one works under the same root.
  const s = setup();
  s.session('conv-1');
  s.round();
  s.session('conv-2', { from: 'conv-1' });
  s.advance(LIVE_PUSH_TIMES.tickMs);
  const list = s.round();
  assert.deepEqual(brief(list).sort(), [['conv-1', 'idle'], ['conv-2', 'working']]);
  assert.equal(list.find((entry) => entry.sessionId === 'conv-2').rootId, 'conv-1', 'the root of its compaction chain');
});

test('a pipeline step gives its segment as role and step; a milestone-linked session is an orchestrator on its milestone; a project alone is not sent', () => {
  const s = setup();
  s.session('conv-step', { step: 'implement' });
  s.session('conv-lead', { slice: null, milestone: MILESTONE });
  s.session('conv-loose', { slice: null });
  const list = s.round();
  const by = (id) => list.find((entry) => entry.sessionId === id);
  assert.deepEqual([by('conv-step').role, by('conv-step').step, by('conv-step').sliceId], ['implement', 'implement', SLICE]);
  assert.deepEqual([by('conv-lead').role, by('conv-lead').step, by('conv-lead').sliceId, by('conv-lead').milestoneId], ['orchestrator', undefined, null, MILESTONE]);
  assert.equal(by('conv-loose'), undefined);
});

test('an entry carries no content: only the entry fields, and no title of the session', () => {
  const s = setup();
  s.session('conv-1', { step: 'implement' });
  const [entry] = s.round();
  for (const key of Object.keys(entry)) assert.ok(LIVE_ACTIVITY_ENTRY_FIELDS.includes(key), key);
  assert.equal(JSON.stringify(entry).includes('Private title'), false);
});

test('a relay that does not share projects with the home sends nothing: not paired, held, or the inbound switch off', () => {
  const unpaired = setup({ pairings: [] });
  unpaired.session('conv-1');
  assert.equal(unpaired.round(), null);
  assert.deepEqual(unpaired.world.fetched, []);
  assert.deepEqual(unpaired.push.pending(HOME), [], 'nothing waits for it either');

  const held = setup({ pairings: [{ ...HOME_ENTRY, identityHold: { since: AT } }] });
  held.session('conv-1');
  assert.equal(held.round(), null);
  assert.deepEqual(held.world.fetched, []);

  const closed = setup();
  closed.world.inbound = false;
  closed.session('conv-1');
  assert.equal(closed.round(), null);
  assert.deepEqual(closed.world.fetched, []);
  // Shared again: the session is told as if new.
  closed.world.inbound = true;
  closed.advance(LIVE_PUSH_TIMES.tickMs);
  assert.deepEqual(brief(closed.round()), [['conv-1', 'working']]);

  // The entries ride only on the fetch to their own home.
  const other = setup({ pairings: [HOME_ENTRY, { id: 'rr-c', relayId: 'relay-fixture-c', name: 'relay C', url: 'https://relay-c.example.test', permission: 'full' }] });
  other.session('conv-1');
  other.push.tick();
  assert.equal(other.push.rider.body('rr-c'), null);
  assert.equal(other.deliver().length, 1);
});

test('a session whose inherited link its home has not answered for sends nothing, no last idle entry either; once the link is checked it is sent', () => {
  const s = setup();
  s.session('conv-new');
  const setRef = (extra) => s.db.prepare('UPDATE conversations SET project_ref_json = ? WHERE id = ?')
    .run(JSON.stringify({ homeRelayId: HOME, projectId: PROJECT, sliceId: SLICE, setAt: AT, ...extra }), 'conv-new');
  setRef({ unverified: true, inherited: true });
  assert.equal(s.push.read().size, 0, 'not among the sessions read');
  assert.equal(s.round(), null);
  s.world.states.set('conv-new', 'waiting');
  s.advance(LIVE_PUSH_TIMES.heartbeatMs);
  assert.equal(s.round(), null, 'no change of state and no heartbeat sends it');
  // It ends before its home answered: there is nothing to take back.
  s.world.states.set('conv-new', 'idle');
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.equal(s.round(), null);
  s.db.prepare("UPDATE conversations SET archived = 1 WHERE id = 'conv-new'").run();
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.equal(s.round(), null);
  assert.deepEqual(s.world.fetched, [], 'no fetch was asked for');
  assert.deepEqual(s.push.pending(HOME), []);

  // The home answered for the link: the session is sent like any other.
  s.db.prepare("UPDATE conversations SET archived = 0 WHERE id = 'conv-new'").run();
  s.world.states.set('conv-new', 'working');
  setRef({});
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.deepEqual(brief(s.round()), [['conv-new', 'working']]);
  // A link that is unchecked but not inherited (its home was not reached when it was set) is sent as before.
  s.session('conv-named');
  s.db.prepare('UPDATE conversations SET project_ref_json = ? WHERE id = ?')
    .run(JSON.stringify({ homeRelayId: HOME, projectId: PROJECT, sliceId: SLICE, setAt: AT, unverified: true }), 'conv-named');
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.deepEqual(brief(s.round()), [['conv-named', 'working']]);
});

test('a fetch that failed sends the entries again after retryMs; a home that does not know them is left alone for longer', () => {
  const s = setup();
  s.session('conv-1');
  s.push.tick();
  assert.equal(s.deliver(() => null).length, 1);
  s.advance(LIVE_PUSH_TIMES.tickMs);
  assert.equal(s.round(), null, 'held back for now');
  assert.equal(s.push.pending(HOME).length, 1, 'but still waiting');
  s.advance(LIVE_PUSH_TIMES.retryMs);
  assert.deepEqual(brief(s.round()), [['conv-1', 'working']]);

  const old = setup();
  old.session('conv-1');
  old.push.tick();
  old.deliver(() => ({ ok: true, events: [] }));
  old.advance(LIVE_PUSH_TIMES.retryMs + LIVE_PUSH_TIMES.tickMs);
  assert.equal(old.round(), null);
  old.advance(LIVE_PUSH_TIMES.unsupportedMs);
  assert.equal(old.round().length, 1);
});

test('a project of this relay: the entries go to its own store, with no fetch', () => {
  const s = setup({ home: SELF });
  s.session('conv-1');
  s.push.tick();
  assert.deepEqual(s.world.own.map(brief), [[['conv-1', 'working']]]);
  assert.deepEqual(s.world.fetched, []);
  s.world.states.set('conv-1', 'idle');
  s.advance(LIVE_PUSH_TIMES.tickMs);
  s.push.tick();
  assert.deepEqual(s.world.own.map(brief), [[['conv-1', 'working']], [['conv-1', 'idle']]]);
});

test('one fetch carries at most pushMax entries; however many sessions changed', () => {
  const s = setup();
  const insert = s.db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, project_ref_json) VALUES (?, 'Chat', ?, ?, ?)`);
  const ref = JSON.stringify({ homeRelayId: HOME, projectId: PROJECT, sliceId: SLICE, setAt: AT });
  for (let index = 0; index < LIVE_ACTIVITY_LIMITS.pushMax; index += 1) {
    insert.run(`conv-${index}`, AT, AT, ref);
    s.world.states.set(`conv-${index}`, 'working');
  }
  s.push.tick();
  assert.equal(s.deliver().length, LIVE_ACTIVITY_LIMITS.pushMax);
  // The sessions all change state before the next round: again one full fetch, never more.
  for (const id of s.world.states.keys()) s.world.states.set(id, 'waiting');
  s.advance(LIVE_PUSH_TIMES.tickMs);
  s.push.tick();
  const list = s.push.rider.body(HOME_ENTRY.id)[LIVE_ACTIVITY_FIELD];
  assert.ok(list.length <= LIVE_ACTIVITY_LIMITS.pushMax);
});

test('the state comes from the session itself: a turn that runs is working', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, project_ref_json) VALUES ('conv-1', 'Chat', ?, ?, ?)`)
    .run(AT, AT, JSON.stringify({ homeRelayId: HOME, projectId: PROJECT, sliceId: SLICE, setAt: AT }));
  let described = { state: 'idle', lastActivityAt: AT };
  const push = createProjectLivePush({
    db, selfRelayId: () => SELF, relays: { list: () => [HOME_ENTRY], getSelfSettings: () => ({}) },
    tracker: () => ({ describe: () => described }), setTimer: () => null, clearTimer: () => {}, logger: { log() {}, warn() {} },
  });
  assert.equal(push.read().get('conv-1').entry.state, 'idle');
  described = { state: 'running', lastActivityAt: '2026-12-20T09:05:00.000Z' };
  assert.deepEqual([push.read().get('conv-1').entry.state, push.read().get('conv-1').entry.lastActivityAt], ['working', '2026-12-20T09:05:00.000Z']);
});

test('a relay with no linked session asks for no relay id; the first linked session does', () => {
  let asked = 0;
  const s = setup({ selfRelayId: () => { asked += 1; return SELF; } });
  s.db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('conv-plain', 'Plain', AT, AT);
  assert.deepEqual(s.round(), null);
  assert.equal(asked, 0, 'a tick over sessions without a project link never asks for the id (it would make one)');
  s.session('conv-1');
  assert.deepEqual(brief(s.round()), [['conv-1', 'working']]);
  assert.ok(asked >= 1, 'a linked session asks for it (its first use makes it)');
});

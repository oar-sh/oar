import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS as PEER_PATHS,
} from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { CLAIM_RELEASES_TABLE } from '../migrations/0059-project-claim-releases.mjs';
import {
  CLAIM_RELEASE_ACTION,
  CLAIM_RELEASE_NOTES,
  CLAIM_RELEASE_PASS_MS,
  CLAIM_RELEASE_TIMEOUT_MS,
  createProjectClaimRelease,
} from './project-claim-release.mjs';
import { PROJECT_ERRORS as E, ProjectError } from './project-service.mjs';
import { createProjectParts } from './project-tool.mjs';
import { RemoteRelayError } from './remote-relay-client.mjs';

// ─── Fixtures ────────────────────────────────────────────────────────────────
//
// This relay (SELF) keeps "alpha" (m1: s1…s5, planned). Its sessions claim
// slices here and on the paired relay HOME; OTHER is a third relay whose
// sessions claim here too. The registry lists HOME; the client records each
// call and answers with `fx.answer`. Timers are recorded, never run alone.

const SELF = 'relay-self';
const HOME = 'relay-b';
const OTHER = 'relay-c';
const AT = '2026-12-01T08:00:00.000Z';
const MINUTE = 60 * 1000;
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const agent = (conversationId) => ({ kind: 'agent', relayId: SELF, conversationId, calledAs: conversationId, relayName: 'relay A', rights: [], lineage: [] });
const peer = (relayId, conversationId) => ({ kind: 'peer', relayId, conversationId, relayName: 'relay B', rights: [], lineage: [] });
const homeEntry = (overrides = {}) => ({
  id: 'r-b', relayId: HOME, name: 'relay-b-test', url: 'https://relay-b.example.test', permission: 'full', epoch: 0, ...overrides,
});

function setup({ answer = async () => ({ ok: true }), entries = [homeEntry()] } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { now: Date.parse('2026-12-01T10:00:00.000Z') };
  const parts = createProjectParts({
    db,
    selfRelayId: () => SELF,
    checker: { async checkCommit() { return { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: AT }; } },
    now: () => clock.now,
    logger: quiet,
  });
  const service = parts.service();
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  for (const key of ['s1', 's2', 's3', 's4', 's5']) service.addSlice(owner, 'alpha', { milestone: 'm1', key, title: key });
  const projectId = service.readProject('alpha', { historyLimit: 0 }).project.id;
  const fx = { db, clock, parts, service, projectId, entries, answer, calls: [], timers: [], cleared: [] };
  fx.make = () => createProjectClaimRelease({
    parts,
    registry: { list: async () => fx.entries },
    client: {
      request: async (entry, method, route, opts) => {
        fx.calls.push({ entry, method, route, opts });
        return fx.answer(entry, method, route, opts);
      },
    },
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, ms };
      fx.timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { fx.cleared.push(timer); },
    logger: quiet,
  });
  fx.claims = fx.make();
  fx.claim = (actor, key) => service.setSliceState(actor, 'alpha', key, { state: 'in_progress' });
  fx.slice = (key) => db.prepare('SELECT * FROM project_slices WHERE project_id = ? AND key = ?').get(projectId, key);
  fx.holder = (key) => JSON.parse(fx.slice(key).claimed_json || 'null');
  fx.lastState = (key) => {
    const row = db.prepare(`SELECT actor_json, after_json FROM project_history WHERE slice_id = ? AND action = 'slice.state' ORDER BY seq DESC LIMIT 1`).get(fx.slice(key).id);
    return { actor: JSON.parse(row.actor_json), after: JSON.parse(row.after_json) };
  };
  fx.rows = () => db.prepare(`SELECT * FROM ${CLAIM_RELEASES_TABLE} ORDER BY home_relay_id, conversation_id`).all();
  fx.row = (conversationId, home = HOME) => db.prepare(`SELECT * FROM ${CLAIM_RELEASES_TABLE} WHERE home_relay_id = ? AND conversation_id = ?`).get(home, conversationId);
  fx.iso = () => new Date(clock.now).toISOString();
  return fx;
}

function addConversation(db, id, { compactedFrom = null, compactedInto = null } = {}) {
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, compacted_from, compacted_into) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, id, AT, AT, compactedFrom, compactedInto);
}

// A session of this relay archived, with its claim on HOME noted: the release waits.
function held(fx, conversationId = 'conv-1', options = {}) {
  addConversation(fx.db, conversationId);
  fx.claims.noteClaimedThere({ home: HOME, calledAs: conversationId });
  const gone = fx.claims.noteConversationGone(conversationId, options);
  assert.equal(gone.held, 1);
  return gone;
}

// ─── This relay's projects ───────────────────────────────────────────────────

test('an archived session gives its in_progress slices back to ready; slices other sessions hold stay theirs', () => {
  const fx = setup();
  addConversation(fx.db, 'conv-1');
  addConversation(fx.db, 'conv-2');
  fx.claim(agent('conv-1'), 's1');
  fx.claim(agent('conv-2'), 's2');
  // The same session id from another relay is another session.
  fx.claim(peer(HOME, 'conv-1'), 's3');

  const gone = fx.claims.noteConversationGone('conv-1');
  assert.deepEqual(gone, { here: [{ projectId: fx.projectId, sliceId: fx.slice('s1').id, released: true }], held: 0 });
  assert.equal(fx.slice('s1').state, 'ready');
  assert.equal(fx.slice('s1').claimed_json, null);
  const last = fx.lastState('s1');
  assert.equal(last.after.note, CLAIM_RELEASE_NOTES.archived);
  assert.equal(last.after.note, 'claim released: session archived');
  assert.deepEqual([last.actor.relayId, last.actor.conversationId], [SELF, 'conv-1'], 'released as the session that held it');
  assert.equal(fx.slice('s2').state, 'in_progress');
  assert.equal(fx.holder('s2').conversationId, 'conv-2');
  assert.equal(fx.slice('s3').state, 'in_progress');
  assert.equal(fx.holder('s3').relayId, HOME);
  assert.deepEqual(fx.calls, [], 'no paired relay is asked for a claim made here');
});

test('a deleted session\'s release says deleted', () => {
  const fx = setup();
  addConversation(fx.db, 'conv-1');
  fx.claim(agent('conv-1'), 's1');
  fx.claims.noteConversationGone('conv-1', { deleted: true });
  assert.equal(fx.slice('s1').state, 'ready');
  assert.equal(fx.lastState('s1').after.note, 'claim released: session deleted');
});

test('a session that holds nothing changes nothing; an empty id is ignored', () => {
  const fx = setup();
  addConversation(fx.db, 'conv-1');
  fx.claim(agent('conv-2'), 's1');
  assert.deepEqual(fx.claims.noteConversationGone('conv-1'), { here: [], held: 0 });
  assert.deepEqual(fx.claims.noteConversationGone(''), { here: [], held: 0 });
  assert.deepEqual(fx.claims.noteConversationGone(null), { here: [], held: 0 });
  assert.equal(fx.slice('s1').state, 'in_progress');
});

test('an older link of a compaction chain releases nothing; the chain\'s later link releases the claim held under its root', () => {
  const fx = setup();
  addConversation(fx.db, 'conv-old', { compactedInto: 'conv-new' });
  addConversation(fx.db, 'conv-new', { compactedFrom: 'conv-old' });
  // A session's claim is recorded under its compaction root.
  fx.claim(agent('conv-old'), 's1');
  fx.claims.noteClaimedThere({ home: HOME, calledAs: 'conv-new' });
  assert.equal(fx.row('conv-old').called_as, 'conv-new', 'the claim there is noted under the root');

  assert.deepEqual(fx.claims.noteConversationGone('conv-old'), { here: [], held: 0 });
  assert.equal(fx.slice('s1').state, 'in_progress');
  assert.equal(fx.row('conv-old').state, 'claimed');

  const gone = fx.claims.noteConversationGone('conv-new');
  assert.equal(gone.held, 1);
  assert.deepEqual(gone.here.map((item) => [item.sliceId, item.released]), [[fx.slice('s1').id, true]]);
  assert.equal(fx.slice('s1').state, 'ready');
  assert.deepEqual([fx.row('conv-old').state, fx.row('conv-old').reason], ['release', 'archived']);
});

test('without the table the release here still runs; nothing is noted or held', async () => {
  const fx = setup();
  fx.db.exec(`DROP TABLE ${CLAIM_RELEASES_TABLE}`);
  addConversation(fx.db, 'conv-1');
  fx.claim(agent('conv-1'), 's1');
  fx.claims.noteClaimedThere({ home: HOME, calledAs: 'conv-1' });
  const gone = fx.claims.noteConversationGone('conv-1');
  assert.equal(gone.held, 0);
  assert.equal(fx.slice('s1').state, 'ready');
  await fx.claims.pass();
  assert.deepEqual(fx.calls, []);
});

// ─── Claims on a paired relay ────────────────────────────────────────────────

test('a claim on a paired relay is noted; the archive holds its release and the pass sends it there', async () => {
  const fx = setup();
  addConversation(fx.db, 'conv-1');
  fx.claims.noteClaimedThere({ home: HOME, calledAs: 'conv-1' });
  // Nothing is noted without the home or the session.
  fx.claims.noteClaimedThere({ home: '', calledAs: 'conv-1' });
  fx.claims.noteClaimedThere({ home: HOME, calledAs: ' ' });
  assert.equal(fx.rows().length, 1);
  assert.deepEqual(fx.row('conv-1'), {
    home_relay_id: HOME, conversation_id: 'conv-1', called_as: 'conv-1', state: 'claimed', reason: null,
    claimed_at: fx.iso(), release_at: null, tries: 0, last_code: null, settled_at: null,
  });

  fx.clock.now += MINUTE;
  const gone = fx.claims.noteConversationGone('conv-1');
  assert.deepEqual(gone, { here: [], held: 1 });
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').reason, fx.row('conv-1').release_at], ['release', 'archived', fx.iso()]);
  assert.deepEqual(fx.calls, [], 'not started: nothing goes before a pass');

  fx.clock.now += MINUTE;
  await fx.claims.pass();
  assert.equal(fx.calls.length, 1);
  const [call] = fx.calls;
  assert.equal(call.entry.relayId, HOME);
  assert.equal(call.method, 'POST');
  assert.equal(call.route, PEER_PATHS[CLAIM_RELEASE_ACTION]);
  assert.equal(call.route, '/api/remote-projects/release-claims');
  assert.deepEqual(call.opts, {
    body: { args: { conversationId: 'conv-1', calledAs: 'conv-1', reason: 'archived' } },
    timeoutMs: CLAIM_RELEASE_TIMEOUT_MS,
    hops: 1,
  });
  const done = fx.row('conv-1');
  assert.deepEqual([done.state, done.tries, done.last_code, done.settled_at], ['released', 1, null, fx.iso()]);

  // Released once: the next pass sends nothing.
  await fx.claims.pass();
  assert.equal(fx.calls.length, 1);

  // A new claim there starts the row over.
  fx.claims.noteClaimedThere({ home: HOME, calledAs: 'conv-1' });
  const again = fx.row('conv-1');
  assert.deepEqual([again.state, again.reason, again.release_at, again.tries, again.last_code, again.settled_at], ['claimed', null, null, 0, null, null]);
});

test('a deleted session\'s release names the reason; the home is asked with the id the session called as', async () => {
  const fx = setup();
  addConversation(fx.db, 'conv-old', { compactedInto: 'conv-new' });
  addConversation(fx.db, 'conv-new', { compactedFrom: 'conv-old' });
  fx.claims.noteClaimedThere({ home: HOME, calledAs: 'conv-new' });
  assert.equal(fx.claims.noteConversationGone('conv-new', { deleted: true }).held, 1);
  await fx.claims.pass();
  assert.deepEqual(fx.calls.map((call) => call.opts.body.args), [{ conversationId: 'conv-old', calledAs: 'conv-new', reason: 'deleted' }]);
  assert.equal(fx.row('conv-old').state, 'released');
});

test('a relay that does not answer keeps the release held; each pass counts a try', async () => {
  const fx = setup({ answer: async () => { throw new RemoteRelayError(CODES.offline, 'relay B did not answer'); } });
  held(fx);
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').tries, fx.row('conv-1').last_code], ['release', 1, CODES.offline]);
  // A 5xx says as little.
  fx.answer = async () => { throw new RemoteRelayError('REMOTE_RELAY_HTTP_503', 'relay B is busy', { status: 503 }); };
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').tries], ['release', 2]);
  assert.equal(fx.row('conv-1').settled_at, null);
  fx.answer = async () => ({ released: 1, kept: 0 });
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').tries], ['released', 3]);
  assert.equal(fx.calls.length, 3);
});

test('a relay without the release route keeps it held as unsupported; once it has the call, it takes it', async () => {
  const fx = setup({ answer: async () => { throw new RemoteRelayError(CODES.notFound, 'no such route', { status: 404 }); } });
  held(fx);
  await fx.claims.pass();
  await fx.claims.pass();
  const row = fx.row('conv-1');
  assert.deepEqual([row.state, row.last_code, row.tries, row.settled_at], ['release', CODES.unsupported, 2, null]);
  // Updated there: the next pass delivers it.
  fx.answer = async () => ({ released: 1, kept: 0 });
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').tries], ['released', 3]);
  assert.equal(fx.calls.length, 3);
});

test('a relay this one may only read is not asked and the release stays held; at full it goes', async () => {
  const fx = setup({ entries: [homeEntry({ permission: 'read' })] });
  held(fx);
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').last_code, fx.row('conv-1').tries], ['release', CODES.forbidden, 1]);
  assert.deepEqual(fx.calls, []);
  fx.entries = [homeEntry({ permission: 'full' })];
  await fx.claims.pass();
  assert.equal(fx.row('conv-1').state, 'released');
  assert.equal(fx.calls.length, 1);
});

test('a refusal by the home\'s gates keeps the release held with its code; only PROJECT_INVALID gives it up', async () => {
  const fx = setup({
    answer: async () => { throw new RemoteRelayError('REMOTE_RELAY_HTTP_429', 'slow down', { status: 429, remoteBody: { code: 'REMOTE_RELAY_RATE_LIMITED' } }); },
  });
  held(fx);
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').last_code, fx.row('conv-1').settled_at], ['release', 'REMOTE_RELAY_RATE_LIMITED', null]);
  fx.answer = async () => { throw new RemoteRelayError('REMOTE_RELAY_HTTP_400', 'invalid', { status: 400, remoteBody: { code: E.invalid } }); };
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').last_code, fx.row('conv-1').settled_at], ['given_up', E.invalid, fx.iso()]);
  await fx.claims.pass();
  assert.equal(fx.calls.length, 2, 'given up: not asked again');
});

test('a home away for more than 14 days, then back: the release is still held and goes out; nothing expires', async () => {
  const fx = setup({ answer: async () => { throw new RemoteRelayError(CODES.offline, 'relay B did not answer'); } });
  held(fx);
  // Every pass for 15 days finds it offline.
  for (let day = 0; day < 15; day += 1) {
    fx.clock.now += 24 * 60 * MINUTE;
    await fx.claims.pass();
  }
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').tries, fx.row('conv-1').settled_at], ['release', 15, null]);
  assert.equal(fx.slice('s1').state, 'planned', 'nothing here was touched');
  fx.answer = async () => ({ released: 1, kept: 0 });
  fx.clock.now += CLAIM_RELEASE_PASS_MS;
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').last_code, fx.row('conv-1').settled_at], ['released', null, fx.iso()]);
  assert.equal(fx.calls.length, 16);
  assert.deepEqual(fx.calls.at(-1).opts.body.args, { conversationId: 'conv-1', calledAs: 'conv-1', reason: 'archived' });
});

test('a relay no longer paired keeps the release held and untried until it is again', async () => {
  const fx = setup({ entries: [] });
  held(fx);
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').tries], ['release', 0]);
  // An entry whose identity is on hold is not the relay either.
  fx.entries = [homeEntry({ identityHold: true })];
  await fx.claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').tries], ['release', 0]);
  assert.deepEqual(fx.calls, []);
  fx.entries = [homeEntry()];
  await fx.claims.pass();
  assert.equal(fx.row('conv-1').state, 'released');
  assert.equal(fx.calls.length, 1);
});

test('a registry that cannot be read leaves the releases held', async () => {
  const fx = setup();
  held(fx);
  const claims = createProjectClaimRelease({
    parts: fx.parts,
    registry: { list: async () => { throw new Error('registry unreadable'); } },
    client: { request: async () => { fx.calls.push('called'); } },
    now: () => fx.clock.now,
    logger: quiet,
  });
  await claims.pass();
  assert.deepEqual([fx.row('conv-1').state, fx.row('conv-1').tries], ['release', 0]);
  assert.deepEqual(fx.calls, []);
});

// ─── The home's side ─────────────────────────────────────────────────────────

test('the home releases only the calling relay\'s sessions it names, and answers how many', async () => {
  const fx = setup();
  fx.claim(peer(HOME, 'conv-far'), 's1');
  fx.claim(peer(HOME, 'conv-far-2'), 's2');
  fx.claim(peer(OTHER, 'conv-far'), 's3');
  fx.claim(peer(HOME, 'conv-near'), 's4');
  fx.claim(agent('conv-far'), 's5');

  const answer = await fx.claims.handlers[CLAIM_RELEASE_ACTION]({
    relayId: HOME,
    relayName: 'relay B',
    body: { args: { conversationId: 'conv-far', calledAs: 'conv-far-2', reason: 'deleted' } },
  });
  assert.deepEqual(answer, { released: 2, kept: 0 });
  for (const key of ['s1', 's2']) {
    assert.equal(fx.slice(key).state, 'ready', key);
    const last = fx.lastState(key);
    assert.equal(last.after.note, 'claim released: session deleted');
    assert.equal(last.actor.relayId, HOME);
  }
  assert.equal(fx.lastState('s1').actor.conversationId, 'conv-far');
  assert.equal(fx.lastState('s2').actor.conversationId, 'conv-far-2');
  for (const key of ['s3', 's4', 's5']) assert.equal(fx.slice(key).state, 'in_progress', key);
});

test('the home reads any reason but deleted as archived', async () => {
  const fx = setup();
  fx.claim(peer(HOME, 'conv-far'), 's1');
  const answer = await fx.claims.handlers[CLAIM_RELEASE_ACTION]({ relayId: HOME, relayName: 'relay B', body: { args: { conversationId: 'conv-far', reason: 'other' } } });
  assert.deepEqual(answer, { released: 1, kept: 0 });
  assert.equal(fx.lastState('s1').after.note, 'claim released: session archived');
});

test('a claim the home cannot give back now is kept and counted; an archived project\'s claims are not read', async () => {
  const fx = setup();
  fx.claim(peer(HOME, 'conv-far'), 's1');
  fx.db.prepare('UPDATE projects SET moving_at = ? WHERE id = ?').run(AT, fx.projectId);
  const kept = await fx.claims.handlers[CLAIM_RELEASE_ACTION]({ relayId: HOME, relayName: 'relay B', body: { args: { conversationId: 'conv-far' } } });
  assert.deepEqual(kept, { released: 0, kept: 1 });
  assert.deepEqual(fx.claims.releaseHere({ relayId: HOME, conversationIds: ['conv-far'], reason: 'archived', kind: 'peer' }),
    [{ projectId: fx.projectId, sliceId: fx.slice('s1').id, released: false, code: E.moving }]);
  assert.equal(fx.slice('s1').state, 'in_progress');

  fx.db.prepare('UPDATE projects SET moving_at = NULL, archived_at = ? WHERE id = ?').run(AT, fx.projectId);
  const none = await fx.claims.handlers[CLAIM_RELEASE_ACTION]({ relayId: HOME, relayName: 'relay B', body: { args: { conversationId: 'conv-far' } } });
  assert.deepEqual(none, { released: 0, kept: 0 });
  assert.equal(fx.slice('s1').state, 'in_progress');
});

test('the home refuses a call that names no session it can read', async () => {
  const fx = setup();
  fx.claim(peer(HOME, 'conv-far'), 's1');
  const invalid = (error) => error instanceof ProjectError && error.code === E.invalid;
  const release = (body) => fx.claims.handlers[CLAIM_RELEASE_ACTION]({ relayId: HOME, relayName: 'relay B', body });
  await assert.rejects(release({}), invalid);
  await assert.rejects(release({ args: 'conv-far' }), invalid);
  await assert.rejects(release({ args: { conversationId: 'conv far!' } }), invalid);
  await assert.rejects(release({ args: { conversationId: 'c'.repeat(201) } }), invalid);
  await assert.rejects(release({ args: { conversationId: 42 } }), invalid);
  assert.equal(fx.slice('s1').state, 'in_progress');
});

// ─── The pass's timer ────────────────────────────────────────────────────────

test('start arms the timer only while a release waits; a held release re-arms it after each pass; stop clears it', async () => {
  const fx = setup({ answer: async () => { throw new RemoteRelayError(CODES.offline, 'relay B did not answer'); } });
  fx.claims.start();
  assert.deepEqual(fx.timers, [], 'nothing waits: no timer');

  // Started, a new release goes at once; held, it arms the next pass.
  held(fx);
  await fx.claims.pass();
  assert.equal(fx.calls.length, 1);
  assert.equal(fx.timers.length, 1);
  assert.equal(fx.timers[0].ms, CLAIM_RELEASE_PASS_MS);

  fx.timers[0].fn();
  await fx.claims.pass();
  assert.equal(fx.calls.length, 2);
  assert.equal(fx.timers.length, 2, 'still held: armed again');
  assert.equal(fx.row('conv-1').tries, 2);

  fx.claims.stop();
  assert.deepEqual(fx.cleared, [fx.timers[1]]);
  // Stopped, a new release waits for the next start.
  held(fx, 'conv-2');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fx.calls.length, 2);
  assert.equal(fx.timers.length, 2);
});

test('a release that lands arms no timer; one waiting at start is armed, not sent at once', async () => {
  const fx = setup();
  fx.claims.start();
  held(fx);
  await fx.claims.pass();
  assert.equal(fx.row('conv-1').state, 'released');
  assert.deepEqual(fx.timers, []);
  fx.claims.stop();
  assert.deepEqual(fx.cleared, [], 'no timer to clear');

  // A release left waiting (the relay restarted): the next start arms the pass.
  held(fx, 'conv-2');
  const restarted = fx.make();
  restarted.start();
  assert.equal(fx.timers.length, 1);
  assert.equal(fx.calls.length, 1, 'armed, not sent');
  fx.timers[0].fn();
  await restarted.pass();
  assert.equal(fx.row('conv-2').state, 'released');
  assert.equal(fx.calls.length, 2);
  restarted.stop();
});

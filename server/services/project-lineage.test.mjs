import test from 'node:test';
import assert from 'node:assert/strict';

import { LINEAGE_MAX, REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { PROJECT_LINEAGE_REASONS as WHY, PROJECT_LINEAGE_TIMEOUT_MS, createProjectLineage, lineageNote } from './project-lineage.mjs';
import { COMMIT, IDS, addConversation, expressMissing, refusedConnection, timedOut, world } from './project-move-test-harness.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import { readRemoteRelayRequest } from './remote-relay-inbound.mjs';

// tin keeps "quince" (s1 implemented by the person, s2 ready). A session
// another relay created before lines were recorded has a bound origin
// without `lineage`; its line is asked of that relay. Invented relays and
// sessions only.

const LINE = REMOTE_RELAY_PROJECT_PEER_PATHS.session_lineage;
const at = (name, conversationId) => ({ relayId: IDS[name], conversationId });

// `id` on relay `on`, created by `creatorId` on relay `from` through their
// pairing: the bound origin as the inbound reader stores it, here without a line.
function createdBy(w, on, id, from, creatorId) {
  addConversation(w[on].db, id);
  const req = tagPrincipal({ headers: {}, body: { origin: { relayId: IDS[from], conversationId: creatorId, hops: 1 } } }, peerPrincipal(w[on].entry(from)));
  const read = readRemoteRelayRequest(req, { inboundEnabled: () => true, listRelays: () => [] });
  assert.equal(read.verified, true);
  createRemoteRelayRepository(w[on].db).setConversationOrigin(id, read.origin);
  assert.equal('lineage' in originOf(w, on, id), false);
}

const rawOrigin = (w, on, id) => w[on].db.prepare('SELECT origin_json FROM conversations WHERE id = ?').get(id).origin_json;
const originOf = (w, on, id) => JSON.parse(rawOrigin(w, on, id));
const setOrigin = (w, on, id, origin) => w[on].db.prepare('UPDATE conversations SET origin_json = ? WHERE id = ?').run(JSON.stringify(origin), id);
const contextOf = (w, on, id) => w[on].parts.verifier().verifierContext(id);

// A tin world without the pending verification of the harness.
function tinWorld() {
  const w = world();
  w.tin.db.prepare(`DELETE FROM project_verifications WHERE id = 'vrf_pending1'`).run();
  return w;
}

const verifyHere = (w, conversationId, slice = 's1') => w.tin.run('update_slice', { relay: 'this', project: 'quince', slice, state: 'verified', commit: COMMIT, check_note: 'ran it' }, { conversationId });

function refused(reply, code, pattern = null) {
  assert.notEqual(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.code, code, JSON.stringify(reply.body));
  if (pattern) assert.match(reply.body.error, pattern);
}

// An agent of tin that implemented s2.
function implementS2(w, conversationId) {
  const actor = { kind: 'agent', relayId: IDS.tin, conversationId, rights: [], lineage: [at('tin', conversationId)], lineageUnknown: false };
  const service = w.tin.service();
  service.setSliceState(actor, 'quince', 's2', { state: 'in_progress' });
  service.setSliceState(actor, 'quince', 's2', { state: 'implemented', commit: COMMIT, branch: 'main' });
}

// ─── The real case ───────────────────────────────────────────────────────────

test('a tin session oak created before lines were recorded verifies: tin asks oak once and stores the line, adding nothing else', async () => {
  const w = tinWorld();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  const before = originOf(w, 'tin', 'c-old');
  assert.equal(contextOf(w, 'tin', 'c-old').lineageUnknown, true);

  const reply = await verifyHere(w, 'c-old');
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
  const asked = w.sent(LINE);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].to, 'oak');
  assert.deepEqual(asked[0].body, { args: { conversationId: 'c-b' } });
  assert.deepEqual(originOf(w, 'tin', 'c-old'), { ...before, lineage: [at('oak', 'c-b')] });
  assert.deepEqual(contextOf(w, 'tin', 'c-old').lineage, [at('tin', 'c-old'), at('oak', 'c-b')]);
  assert.ok(w.tin.logs.some((line) => /\[projects\] line filled .* entries=1/.test(line)), w.tin.logs.join('\n'));

  // Known now: the next write asks nobody.
  const again = await w.tin.run('update_slice', { relay: 'this', project: 'quince', slice: 's2', state: 'in_progress' }, { conversationId: 'c-old' });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(w.sent(LINE).length, 1);
});

test('an oak session elm created before lines were recorded verifies a slice on tin: oak asks elm before it calls tin', async () => {
  const w = tinWorld();
  createdBy(w, 'oak', 'c-old', 'elm', 'c-a');
  const reply = await w.oak.run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: 's1', state: 'verified', commit: COMMIT, check_note: 'ran it' }, { conversationId: 'c-old' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
  const asked = w.sent(LINE);
  assert.deepEqual(asked.map((row) => [row.from, row.to, row.body.args.conversationId]), [['oak', 'elm', 'c-a']]);
  assert.deepEqual(originOf(w, 'oak', 'c-old').lineage, [at('elm', 'c-a')]);
});

test('a line had from the creating relay still names the implementer: the session it created cannot verify', async () => {
  const w = tinWorld();
  // oak's c-b was created by tin's c-impl, which implemented s2.
  addConversation(w.tin.db, 'c-impl');
  implementS2(w, 'c-impl');
  setOrigin(w, 'oak', 'c-b', { relayId: IDS.tin, conversationId: 'c-impl', verified: true, entryId: 'r-tin', epoch: 0, lineage: [at('tin', 'c-impl')] });
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  refused(await verifyHere(w, 'c-old', 's2'), E.sameSession);
  assert.equal(w.sent(LINE).length, 1);
  assert.deepEqual(contextOf(w, 'tin', 'c-old').lineage, [at('tin', 'c-old'), at('oak', 'c-b'), at('tin', 'c-impl')]);
});

test('a checker on oak books verified on tin\'s project through the pairing, the implementer a tin session', async () => {
  const w = tinWorld();
  addConversation(w.tin.db, 'c-impl');
  implementS2(w, 'c-impl');
  // oak's c-b has no creator: its own line, nothing to ask.
  const reply = await w.oak.run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: 's2', state: 'verified', commit: COMMIT, check_note: 'ran it' }, { conversationId: 'c-b' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const row = w.tin.slice(w.quince.id, 's2');
  assert.equal(row.state, 'verified');
  assert.equal(row.commit_check, 'ok');
  const verified = JSON.parse(row.verified_json);
  assert.deepEqual([verified.by.relayId, verified.by.conversationId], [IDS.oak, 'c-b']);
  assert.equal(JSON.parse(row.implemented_json).conversationId, 'c-impl');
  assert.equal(w.sent(LINE).length, 0);
});

// ─── Answers tin does not take ───────────────────────────────────────────────

test('an answer that is not a line of oak\'s own session is not stored, and the call is refused', async () => {
  const nine = [at('oak', 'c-b'), ...Array.from({ length: LINEAGE_MAX }, (_, i) => at('elm', `c-${i}`))];
  const notAccepted = /the relay "oak-test" that created it gave a line/;
  const cases = [
    ['first entry on another relay', { known: true, lineage: [at('elm', 'c-a')] }, notAccepted],
    ['first entry on tin', { known: true, lineage: [at('tin', 'c-a')] }, notAccepted],
    ['malformed', { known: true, lineage: [{ relayId: IDS.oak }] }, notAccepted],
    ['not a list', { known: true, lineage: 'c-b' }, notAccepted],
    ['empty', { known: true, lineage: [] }, notAccepted],
    ['longer than LINEAGE_MAX', { known: true, lineage: nine }, notAccepted],
    ['known not true', { known: 'yes', lineage: [at('oak', 'c-b')] }, /does not know the line/],
  ];
  for (const [label, body, pattern] of cases) {
    const w = tinWorld();
    createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
    const raw = rawOrigin(w, 'tin', 'c-old');
    w.after.push((record, reply) => {
      if (record.path === LINE) reply.body = { ok: true, ...body };
    });
    const reply = await verifyHere(w, 'c-old');
    refused(reply, E.lineageUnknown, pattern);
    assert.equal(rawOrigin(w, 'tin', 'c-old'), raw, label);
    assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented', label);
  }
});

test('oak does not know the line: nothing is stored, the call is refused, the next call asks again', async () => {
  const w = tinWorld();
  // oak's c-b has a bound origin from elm without a line itself.
  createdBy(w, 'oak', 'c-mid', 'elm', 'c-a');
  createdBy(w, 'tin', 'c-old', 'oak', 'c-mid');
  const raw = rawOrigin(w, 'tin', 'c-old');
  refused(await verifyHere(w, 'c-old'), E.lineageUnknown, /does not know the line of its creating session either/);
  refused(await verifyHere(w, 'c-old'), E.lineageUnknown);
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw);
  assert.equal(w.sent(LINE).length, 2, 'no negative answer is kept');
  // The answering relay walked its own rows only: it asked elm nothing.
  assert.deepEqual(w.log.map((row) => [row.from, row.to]), [['tin', 'oak'], ['tin', 'oak']]);
});

test('entries naming tin are walked from tin\'s rows: a dropped tin ancestor, a missing row and the asking session itself refuse', async () => {
  // oak drops tin's c-impl from the line of tin's c-mid (c-impl created c-mid on tin).
  const w = tinWorld();
  addConversation(w.tin.db, 'c-impl');
  implementS2(w, 'c-impl');
  addConversation(w.tin.db, 'c-mid');
  setOrigin(w, 'tin', 'c-mid', { local: true, relayId: IDS.tin, conversationId: 'c-impl' });
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  w.after.push((record, reply) => {
    if (record.path === LINE) reply.body = { ok: true, known: true, lineage: [at('oak', 'c-b'), at('tin', 'c-mid')] };
  });
  refused(await verifyHere(w, 'c-old', 's2'), E.sameSession);
  assert.deepEqual(contextOf(w, 'tin', 'c-old').lineage, [at('tin', 'c-old'), at('oak', 'c-b'), at('tin', 'c-mid'), at('tin', 'c-impl')]);

  for (const named of ['c-gone', 'c-old']) {
    const v = tinWorld();
    createdBy(v, 'tin', 'c-old', 'oak', 'c-b');
    v.after.push((record, reply) => {
      if (record.path === LINE) reply.body = { ok: true, known: true, lineage: [at('oak', 'c-b'), at('tin', named)] };
    });
    refused(await verifyHere(v, 'c-old'), E.lineageUnknown);
    assert.equal(contextOf(v, 'tin', 'c-old').lineageUnknown, true, named);
  }
});

test('a line oak sends with a call to tin is walked on tin too: a tin ancestor oak cannot see refuses, a tin row that does not exist is unknown', async () => {
  // oak's c-b was created by tin's c-mid, which tin's c-impl created; c-impl implemented s2.
  const w = tinWorld();
  addConversation(w.tin.db, 'c-impl');
  implementS2(w, 'c-impl');
  addConversation(w.tin.db, 'c-mid');
  setOrigin(w, 'tin', 'c-mid', { local: true, relayId: IDS.tin, conversationId: 'c-impl' });
  setOrigin(w, 'oak', 'c-b', { relayId: IDS.tin, conversationId: 'c-mid', verified: true, entryId: 'r-tin', epoch: 0, lineage: [at('tin', 'c-mid')] });
  assert.deepEqual(contextOf(w, 'oak', 'c-b').lineage, [at('oak', 'c-b'), at('tin', 'c-mid')]);
  const verifyFromOak = (v, slice) => v.oak.run('update_slice', { relay: 'tin-test', project: v.quince.id, slice, state: 'verified', commit: COMMIT, check_note: 'ran it' }, { conversationId: 'c-b' });
  refused(await verifyFromOak(w, 's2'), E.sameSession);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'implemented');
  assert.equal(w.sent(LINE).length, 0);

  // The line names a tin session tin has no row for.
  const v = tinWorld();
  setOrigin(v, 'oak', 'c-b', { relayId: IDS.tin, conversationId: 'c-ghost', verified: true, entryId: 'r-tin', epoch: 0, lineage: [at('tin', 'c-ghost')] });
  refused(await verifyFromOak(v, 's1'), E.lineageUnknown);
  assert.equal(v.tin.slice(v.quince.id, 's1').state, 'implemented');
  assert.equal(v.sent(LINE).length, 0);
});

test('tin cannot read its own relay id: a line oak sends is not taken as it came, so a dropped tin ancestor cannot pass', async () => {
  const verifyFromOak = (v, slice, conversationId) => v.oak.run('update_slice', { relay: 'tin-test', project: v.quince.id, slice, state: 'verified', commit: COMMIT, check_note: 'ran it' }, { conversationId });
  for (const [label, unreadable] of [['throws', () => { throw new Error('no instance id yet'); }], ['empty', () => '']]) {
    // oak's c-b was created by tin's c-mid, which tin's c-impl created; c-impl
    // implemented s2. oak's line for c-b names c-mid but not c-impl.
    const w = tinWorld();
    addConversation(w.tin.db, 'c-impl');
    implementS2(w, 'c-impl');
    addConversation(w.tin.db, 'c-mid');
    setOrigin(w, 'tin', 'c-mid', { local: true, relayId: IDS.tin, conversationId: 'c-impl' });
    setOrigin(w, 'oak', 'c-b', { relayId: IDS.tin, conversationId: 'c-mid', verified: true, entryId: 'r-tin', epoch: 0, lineage: [at('tin', 'c-mid')] });
    w.tin.parts.selfRelayId = unreadable;
    refused(await verifyFromOak(w, 's2', 'c-b'), E.lineageUnknown);
    assert.equal(w.tin.slice(w.quince.id, 's2').state, 'implemented', label);
    // Nor a line that names no tin session: whether it does is not known.
    refused(await verifyFromOak(w, 's1', 'c-a'), E.lineageUnknown);
    assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented', label);
  }

  // With the id read, a line that names no tin session is taken as sent.
  const k = tinWorld();
  const reply = await verifyFromOak(k, 's1', 'c-a');
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(k.tin.slice(k.quince.id, 's1').state, 'verified');
});

test('a well-formed line of oak\'s that tin\'s own walk does not accept is not kept: the next honest answer verifies', async () => {
  // A tin entry tin has no row for, and the asking session named as its own ancestor.
  for (const named of ['c-gone', 'c-old']) {
    const w = tinWorld();
    createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
    const raw = rawOrigin(w, 'tin', 'c-old');
    w.after.push((record, reply) => {
      if (record.path === LINE) reply.body = { ok: true, known: true, lineage: [at('oak', 'c-b'), at('tin', named)] };
    });
    refused(await verifyHere(w, 'c-old'), E.lineageUnknown, /the relay "oak-test" that created it gave a line .* does not accept/);
    assert.equal(rawOrigin(w, 'tin', 'c-old'), raw, named);
    assert.equal(w.tin.db.inTransaction, false, named);

    // oak answers its own walk now.
    w.clear();
    const reply = await verifyHere(w, 'c-old');
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified', named);
    assert.deepEqual(originOf(w, 'tin', 'c-old').lineage, [at('oak', 'c-b')], named);
    assert.equal(w.sent(LINE).length, 2, named);
  }
});

test('a line that crosses two old sessions is filled row by row: a gap at another row further on does not refuse the first line', async () => {
  // tin c-old ← oak c-b ← tin c-mid ← oak c-r; tin's c-old and c-mid were created before lines were recorded.
  const w = tinWorld();
  createdBy(w, 'tin', 'c-mid', 'oak', 'c-r');
  addConversation(w.oak.db, 'c-r');
  setOrigin(w, 'oak', 'c-b', { relayId: IDS.tin, conversationId: 'c-mid', verified: true, entryId: 'r-tin', epoch: 0, lineage: [at('tin', 'c-mid')] });
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  const reply = await verifyHere(w, 'c-old');
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(w.sent(LINE).map((row) => row.body.args.conversationId), ['c-b', 'c-r']);
  assert.deepEqual(originOf(w, 'tin', 'c-old').lineage, [at('oak', 'c-b'), at('tin', 'c-mid')]);
  assert.deepEqual(originOf(w, 'tin', 'c-mid').lineage, [at('oak', 'c-r')]);
  assert.deepEqual(contextOf(w, 'tin', 'c-old').lineage, [at('tin', 'c-old'), at('oak', 'c-b'), at('tin', 'c-mid'), at('oak', 'c-r')]);
});

test('a line that runs past LINEAGE_MAX before the gap further on is not kept', async () => {
  // oak's line for c-b names tin's c-mid last; c-mid's own creator then is
  // the entry past LINEAGE_MAX (8) with five elm sessions between, not with four.
  for (const [between, kept] of [[5, false], [4, true]]) {
    const w = tinWorld();
    createdBy(w, 'tin', 'c-mid', 'oak', 'c-r');
    addConversation(w.oak.db, 'c-r');
    createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
    const line = [at('oak', 'c-b'), ...Array.from({ length: between }, (_, i) => at('elm', `c-e${i}`)), at('tin', 'c-mid')];
    w.after.push((record, reply) => {
      if (record.path === LINE && record.body.args.conversationId === 'c-b') reply.body = { ok: true, known: true, lineage: line };
    });
    const outcome = await w.tin.tool().ensureLine('c-old');
    assert.equal(w.sent(LINE)[0].body.args.conversationId, 'c-b');
    if (kept) {
      assert.deepEqual(originOf(w, 'tin', 'c-old').lineage, line);
    } else {
      assert.equal(outcome.reason, WHY.notAccepted);
      assert.equal('lineage' in originOf(w, 'tin', 'c-old'), false);
      assert.equal(w.sent(LINE).length, 1);
    }
  }
});

test('a line bound when the session was created is never asked for or rewritten, even one tin\'s walk does not accept', async () => {
  const bound = (line) => ({ relayId: IDS.oak, conversationId: 'c-b', verified: true, entryId: 'r-oak', epoch: 0, hops: 1, lineage: line });
  for (const [label, line, known] of [['passes', [at('oak', 'c-b')], true], ['fails', [at('oak', 'c-b'), at('tin', 'c-gone')], false]]) {
    const w = tinWorld();
    addConversation(w.tin.db, 'c-new');
    setOrigin(w, 'tin', 'c-new', bound(line));
    const raw = rawOrigin(w, 'tin', 'c-new');
    w.after.push((record, reply) => {
      if (record.path === LINE) reply.body = { ok: true, known: true, lineage: [at('oak', 'c-b')] };
    });
    assert.deepEqual(await w.tin.tool().ensureLine('c-new'), { known, filled: false }, label);
    if (!known) refused(await verifyHere(w, 'c-new'), E.lineageUnknown);
    assert.equal(w.sent(LINE).length, 0, label);
    assert.equal(rawOrigin(w, 'tin', 'c-new'), raw, label);
  }
});

// ─── No request without the pairing that bound the origin ────────────────────

test('an origin that does not carry weight now asks nobody and is refused', async () => {
  const cases = [
    ['unbound', (w) => setOrigin(w, 'tin', 'c-old', { ...originOf(w, 'tin', 'c-old'), verified: false }), null],
    ['new key epoch', (w) => { w.tin.entry('oak').epoch = 1; }, /not a current pairing/],
    ['identity held', (w) => { w.tin.entry('oak').identityHold = true; }, /not a current pairing/],
    ['inbound only', (w) => { w.tin.entry('oak').inboundOnly = true; }, /not a current pairing/],
    ['pairing gone', (w) => { w.tin.entries = w.tin.entries.filter((entry) => entry.relayId !== IDS.oak); }, /not a current pairing/],
    ['entry now names another relay', (w) => { w.tin.entry('oak').relayId = IDS.elm; }, /not a current pairing/],
  ];
  for (const [label, change, pattern] of cases) {
    const w = tinWorld();
    createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
    change(w);
    const raw = rawOrigin(w, 'tin', 'c-old');
    refused(await verifyHere(w, 'c-old'), E.lineageUnknown, pattern);
    assert.equal(w.sent(LINE).length, 0, label);
    assert.equal(rawOrigin(w, 'tin', 'c-old'), raw, label);
  }
});

test('oak offline or running an older OAR: refused with a note naming it; once oak answers the next call verifies', async () => {
  const w = tinWorld();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  w.offline.add('oak');
  refused(await verifyHere(w, 'c-old'), E.lineageUnknown, /the relay "oak-test" that created it did not answer .*the next call asks again/);
  w.offline.delete('oak');
  w.fault(LINE, expressMissing(LINE));
  refused(await verifyHere(w, 'c-old'), E.lineageUnknown, /"oak-test" .* runs an older OAR/);
  assert.equal('lineage' in originOf(w, 'tin', 'c-old'), false);
  const reply = await verifyHere(w, 'c-old');
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(w.sent(LINE).length, 3);
});

test('a checker on oak whose creating relay elm is offline: tin refuses its verify with PROJECT_LINEAGE_UNKNOWN, naming elm', async () => {
  const w = tinWorld();
  createdBy(w, 'oak', 'c-old', 'elm', 'c-a');
  w.offline.add('elm');
  const verifyFromOak = () => w.oak.run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: 's1', state: 'verified', commit: COMMIT, check_note: 'ran it' }, { conversationId: 'c-old' });
  refused(await verifyFromOak(), E.lineageUnknown, /This relay could not send the session's line: the relay "elm-test" that created it did not answer .*the next call asks again/);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented');
  assert.deepEqual(w.sent(LINE).map((row) => [row.from, row.to]), [['oak', 'elm']]);
  assert.equal('lineage' in originOf(w, 'oak', 'c-old'), false);
  // elm is back: the next call asks again and verifies.
  w.offline.delete('elm');
  const reply = await verifyFromOak();
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
});

test('oak that does not accept the request (inbound off): refused with its own note, not as offline', async () => {
  const w = tinWorld();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  w.oak.inbound = false;
  const reply = await verifyHere(w, 'c-old');
  refused(reply, E.lineageUnknown, /the relay "oak-test" that created it does not accept this request \(inbound off or not paired\)/);
  assert.doesNotMatch(reply.body.error, /offline/);
  assert.equal(w.sent(LINE).length, 1);
  w.oak.inbound = true;
  const again = await verifyHere(w, 'c-old');
  assert.equal(again.status, 200, JSON.stringify(again.body));
});

// ─── The answering side ──────────────────────────────────────────────────────

test('session_lineage answers the relay\'s own walk and asks no other relay', async () => {
  const w = world();
  const own = await w.oak.peerFrom('tin', 'session_lineage', { args: { conversationId: 'c-b' } });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.known, true);
  assert.deepEqual(own.body.lineage, [at('oak', 'c-b')]);

  createdBy(w, 'oak', 'c-gap', 'elm', 'c-a');
  const gap = await w.oak.peerFrom('tin', 'session_lineage', { args: { conversationId: 'c-gap' } });
  assert.deepEqual([gap.status, gap.body.known, gap.body.lineage], [200, false, []]);
  const none = await w.oak.peerFrom('tin', 'session_lineage', { args: { conversationId: 'c-nobody' } });
  assert.deepEqual([none.status, none.body.known], [200, false]);
  assert.equal(w.log.length, 0, 'oak asked nobody');

  // A line of the asker's sessions and oak's: as relay and session alone.
  createdBy(w, 'oak', 'c-kid', 'tin', 'c-a');
  setOrigin(w, 'oak', 'c-kid', { ...originOf(w, 'oak', 'c-kid'), title: 'Secret plan', lineage: [{ ...at('tin', 'c-a'), title: 'Secret plan', calledAs: 'c-alias' }] });
  const line = await w.oak.peerFrom('tin', 'session_lineage', { args: { conversationId: 'c-kid' } });
  assert.equal(line.status, 200, JSON.stringify(line.body));
  assert.deepEqual(line.body.lineage, [at('oak', 'c-kid'), at('tin', 'c-a')]);
  assert.doesNotMatch(JSON.stringify(line.body), /Secret|c-alias/);

  for (const conversationId of ['', 'has space', 'x'.repeat(201), 7]) {
    const bad = await w.oak.peerFrom('tin', 'session_lineage', { args: { conversationId } });
    assert.equal(bad.status, 400, String(conversationId));
    assert.equal(bad.body.code, E.invalid);
  }
});

test('session_lineage answers a relay only for a session that has it open, and never a line that reaches a third relay', async () => {
  // oak's c-kid was created by elm's c-a; tin and elm both ask oak for its line.
  const w = world();
  createdBy(w, 'oak', 'c-kid', 'elm', 'c-a');
  setOrigin(w, 'oak', 'c-kid', { ...originOf(w, 'oak', 'c-kid'), lineage: [at('elm', 'c-a')] });
  const ask = (from) => w.oak.peerFrom(from, 'session_lineage', { args: { conversationId: 'c-kid' } });
  const closed = { known: false, lineage: [] };
  const answer = (reply) => ({ known: reply.body.known, lineage: reply.body.lineage });
  const noElm = (reply) => assert.doesNotMatch(JSON.stringify(reply.body), /c-a\b|relay-elm-id/);

  // Open to nobody: nothing.
  w.oak.opened = new Set();
  const none = await ask('tin');
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.deepEqual(answer(none), closed);
  noElm(none);

  // Open to elm (a mention of elm): elm gets its own session's line; tin nothing.
  w.oak.opened.add(`c-kid|${w.oak.entry('elm').id}`);
  assert.deepEqual(answer(await ask('tin')), closed);
  assert.deepEqual(answer(await ask('elm')), { known: true, lineage: [at('oak', 'c-kid'), at('elm', 'c-a')] });

  // Open to tin by a mention, or because a tin agent wrote to it: still
  // nothing, the line reaches elm (not the whole line, and no part of it).
  w.oak.opened.add(`c-kid|${w.oak.entry('tin').id}`);
  const mentioned = await ask('tin');
  assert.deepEqual(answer(mentioned), closed);
  noElm(mentioned);
  w.oak.opened = new Set();
  w.oak.contacts = new Set([`c-kid|${IDS.tin}`]);
  const contacted = await ask('tin');
  assert.deepEqual(answer(contacted), closed);
  noElm(contacted);
  assert.deepEqual(answer(await ask('elm')), closed);
  assert.equal(w.log.length, 0, 'oak asked nobody');
});

test('the home\'s lanes and checkers on two paired relays, each created from the home, keep their lines and book verified', async () => {
  // tin keeps quince; oak's lane c-lane was created by tin's c-h1, elm's
  // c-chk by tin's c-h2, and elm's c-chk2 by c-chk on elm itself.
  const w = tinWorld();
  for (const id of ['c-h1', 'c-h2']) addConversation(w.tin.db, id);
  createdBy(w, 'oak', 'c-lane', 'tin', 'c-h1');
  createdBy(w, 'elm', 'c-chk', 'tin', 'c-h2');
  addConversation(w.elm.db, 'c-chk2');
  setOrigin(w, 'elm', 'c-chk2', { local: true, relayId: IDS.elm, conversationId: 'c-chk' });
  const book = (on, conversationId, args) => w[on].run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: 's2', ...args }, { conversationId });
  for (const state of ['in_progress', 'implemented']) {
    const reply = await book('oak', 'c-lane', state === 'implemented' ? { state, commit: COMMIT, branch: 'main' } : { state });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  }
  const reply = await book('elm', 'c-chk2', { state: 'verified', commit: COMMIT, check_note: 'ran it' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const row = w.tin.slice(w.quince.id, 's2');
  assert.deepEqual([row.state, row.commit_check], ['verified', 'ok']);
  assert.equal(JSON.parse(row.implemented_json).conversationId, 'c-lane');
  assert.ok(!JSON.stringify(reply.body).includes(E.lineageUnknown));
  // Asked by the home afterwards, both lines stay known.
  for (const [on, id, line] of [['oak', 'c-lane', [at('oak', 'c-lane'), at('tin', 'c-h1')]], ['elm', 'c-chk2', [at('elm', 'c-chk2'), at('elm', 'c-chk'), at('tin', 'c-h2')]]]) {
    const asked = await w[on].peerFrom('tin', 'session_lineage', { args: { conversationId: id } });
    assert.deepEqual([asked.body.known, asked.body.lineage], [true, line], id);
  }
});

test('an implementer on a third relay cannot verify through a line oak will not give: unknown, never passed', async () => {
  // elm's c-impl implemented s2 and created oak's c-b, which created tin's c-old before lines were recorded.
  const w = tinWorld();
  const actor = { kind: 'agent', relayId: IDS.elm, conversationId: 'c-impl', rights: [], lineage: [at('elm', 'c-impl')], lineageUnknown: false };
  w.tin.service().setSliceState(actor, 'quince', 's2', { state: 'in_progress' });
  w.tin.service().setSliceState(actor, 'quince', 's2', { state: 'implemented', commit: COMMIT, branch: 'main' });
  setOrigin(w, 'oak', 'c-b', { relayId: IDS.elm, conversationId: 'c-impl', verified: true, entryId: 'r-elm', epoch: 0, lineage: [at('elm', 'c-impl')] });
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  const raw = rawOrigin(w, 'tin', 'c-old');
  refused(await verifyHere(w, 'c-old', 's2'), E.lineageUnknown, /does not know the line/);
  assert.equal(w.sent(LINE).length, 1);
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'implemented');
});

test('a tin session whose oak creator has tin closed stays unknown: nothing is stored, the call is refused; open, it verifies', async () => {
  const w = tinWorld();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  const raw = rawOrigin(w, 'tin', 'c-old');
  w.oak.opened = new Set([`c-b|${w.oak.entry('elm').id}`]);
  refused(await verifyHere(w, 'c-old'), E.lineageUnknown, /does not know the line/);
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented');
  w.oak.opened.add(`c-b|${w.oak.entry('tin').id}`);
  const reply = await verifyHere(w, 'c-old');
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(originOf(w, 'tin', 'c-old').lineage, [at('oak', 'c-b')]);
});

// ─── The walk ────────────────────────────────────────────────────────────────

test('a line that crosses between the relays more than once is known; an archived tin ancestor is walked, a deleted one is not', () => {
  const w = world();
  // tin c-old ← oak c-b ← tin c-mid ← oak c-r ← tin c-top (a person's session).
  for (const id of ['c-old', 'c-mid', 'c-top']) addConversation(w.tin.db, id);
  setOrigin(w, 'tin', 'c-mid', { relayId: IDS.oak, conversationId: 'c-r', verified: true, entryId: 'r-oak', epoch: 0, lineage: [at('oak', 'c-r'), at('tin', 'c-top')] });
  setOrigin(w, 'tin', 'c-old', { relayId: IDS.oak, conversationId: 'c-b', verified: true, entryId: 'r-oak', epoch: 0, lineage: [at('oak', 'c-b'), at('tin', 'c-mid'), at('oak', 'c-r'), at('tin', 'c-top')] });
  const line = [at('tin', 'c-old'), at('oak', 'c-b'), at('tin', 'c-mid'), at('oak', 'c-r'), at('tin', 'c-top')];
  assert.deepEqual(contextOf(w, 'tin', 'c-old'), { conversationId: 'c-old', lineage: line, lineageUnknown: false });

  w.tin.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run('c-mid');
  assert.deepEqual(contextOf(w, 'tin', 'c-old').lineage, line, 'archived: still walked');

  w.tin.db.prepare('DELETE FROM conversations WHERE id = ?').run('c-mid');
  assert.equal(contextOf(w, 'tin', 'c-old').lineageUnknown, true, 'deleted: unknown');
  assert.equal(w.tin.parts.verifier().lineGap('c-old'), null, 'not a line to ask for');
});

test('the same session id on two relays stays two entries', async () => {
  const w = world();
  createdBy(w, 'tin', 'c-same', 'oak', 'c-same');
  addConversation(w.oak.db, 'c-same');
  const tool = w.tin.tool();
  assert.deepEqual(await tool.ensureLine('c-same'), { known: true, filled: true });
  assert.deepEqual(contextOf(w, 'tin', 'c-same').lineage, [at('tin', 'c-same'), at('oak', 'c-same')]);
});

// ─── The request ─────────────────────────────────────────────────────────────

// tin's asking side with a client the test holds.
function asker(w, client, options = {}) {
  return createProjectLineage({ db: w.tin.db, verifier: () => w.tin.parts.verifier(), registry: w.tin.registry, client, logger: { log() {}, warn() {} }, ...options });
}

test('one request at a time for a session, at most five seconds, and a store only of what was read', async () => {
  const w = world();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  const calls = [];
  let answer;
  const client = { request: (entry, method, path, opts) => { calls.push({ entry: entry.id, method, path, opts }); return new Promise((resolve) => { answer = resolve; }); } };
  const still = { now: () => Date.parse('2026-12-01T10:00:00.000Z') };
  const ask = asker(w, client, still);
  const first = ask.ensure('c-old');
  const second = ask.ensure('c-old');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, 'the second waits on the first');
  assert.deepEqual({ ...calls[0], opts: { ...calls[0].opts } }, { entry: 'r-oak', method: 'POST', path: LINE, opts: { body: { args: { conversationId: 'c-b' } }, hops: 1, timeoutMs: PROJECT_LINEAGE_TIMEOUT_MS } });
  assert.equal(PROJECT_LINEAGE_TIMEOUT_MS, 5000);
  answer({ ok: true, known: true, lineage: [at('oak', 'c-b')] });
  assert.deepEqual(await first, { known: true, filled: true });
  assert.deepEqual(await second, { known: true, filled: true });

  // A client that never answers: given up at the limit, nothing stored.
  createdBy(w, 'tin', 'c-slow', 'oak', 'c-b');
  const silent = asker(w, { request: (entry, method, path, opts) => { calls.push({ opts }); return new Promise(() => {}); } }, { timeoutMs: 30 });
  const started = Date.now();
  const late = await silent.ensure('c-slow');
  assert.equal(late.reason, WHY.unreachable);
  assert.ok(Date.now() - started < 2000);
  assert.equal(calls.at(-1).opts.timeoutMs <= 30, true);
  // Never more than five seconds, whatever is asked for.
  const capped = asker(w, { request: (entry, method, path, opts) => { calls.push({ opts }); return Promise.reject(new Error('down')); } }, { ...still, timeoutMs: 60_000 });
  assert.equal((await capped.ensure('c-slow')).reason, WHY.unreachable);
  assert.equal(calls.at(-1).opts.timeoutMs, PROJECT_LINEAGE_TIMEOUT_MS);

  // The origin changed between the read and the answer: left alone, asked once.
  createdBy(w, 'tin', 'c-raced', 'oak', 'c-b');
  let asks = 0;
  const racing = asker(w, { request: async () => { asks += 1; setOrigin(w, 'tin', 'c-raced', { ...originOf(w, 'tin', 'c-raced'), hops: 1 + asks }); return { ok: true, known: true, lineage: [at('oak', 'c-b')] }; } });
  const raced = await racing.ensure('c-raced');
  assert.deepEqual(raced, { known: false, filled: true, reason: WHY.notAccepted, relayName: 'oak-test', note: lineageNote(WHY.notAccepted, 'oak-test') });
  assert.equal(asks, 1);
  assert.equal(originOf(w, 'tin', 'c-raced').hops, 2);
  assert.equal('lineage' in originOf(w, 'tin', 'c-raced'), false);

  // A throwing client or verifier: ensure never throws.
  const broken = asker(w, { request: () => { throw new Error('sync'); } });
  assert.equal((await broken.ensure('c-raced')).known, false);
  const blind = createProjectLineage({ db: w.tin.db, verifier: () => { throw new Error('no verifier'); }, registry: w.tin.registry, client, logger: { log() {}, warn() {} } });
  assert.deepEqual(await blind.ensure('c-old'), { known: false, filled: false });
});

test('a line stored once is never replaced: not by a later answer, nor by one that crosses an honest store', async () => {
  const w = world();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  addConversation(w.tin.db, 'c-x');
  const answers = [[at('oak', 'c-b')], [at('oak', 'c-b'), at('tin', 'c-x')]];
  let asks = 0;
  const ask = asker(w, { request: async () => ({ ok: true, known: true, lineage: answers[asks++] }) });
  assert.deepEqual(await ask.ensure('c-old'), { known: true, filled: true });
  const raw = rawOrigin(w, 'tin', 'c-old');
  assert.deepEqual(await ask.ensure('c-old'), { known: true, filled: false });
  assert.equal(asks, 1, 'a known line asks nobody');
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw);

  // Another store lands while the answer is on its way: the answer is dropped.
  createdBy(w, 'tin', 'c-two', 'oak', 'c-b');
  const honest = { ...originOf(w, 'tin', 'c-two'), lineage: [at('oak', 'c-b')] };
  const crossing = asker(w, { request: async () => { setOrigin(w, 'tin', 'c-two', honest); return { ok: true, known: true, lineage: [at('oak', 'c-b'), at('tin', 'c-x')] }; } });
  assert.deepEqual(await crossing.ensure('c-two'), { known: true, filled: true });
  assert.deepEqual(originOf(w, 'tin', 'c-two'), honest);
});

test('a line is kept only on the walk\'s word: a gap at the row just filled, or a walk that throws, keeps nothing and leaves no transaction open', async () => {
  // A walk that throws is this relay's own failure, not oak's answer: asked again next time.
  const cases = [
    // The walk names the filled row itself as the row without a line.
    ['gap at the filled row', (real) => ({
      verifierContext: (id) => ({ ...real.verifierContext(id), lineageUnknown: true }),
      lineGap: (id) => ({ conversationId: id, origin: { relayId: IDS.oak, conversationId: 'c-b' } }),
    }), WHY.notAccepted],
    ['walk throws', () => ({
      verifierContext: () => { throw Object.assign(new Error('disk'), { code: 'SQLITE_IOERR' }); },
      lineGap: () => { throw new Error('disk'); },
    }), WHY.unreachable],
  ];
  for (const [label, inside, reason] of cases) {
    const w = world();
    createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
    const raw = rawOrigin(w, 'tin', 'c-old');
    const logs = [];
    const real = () => w.tin.parts.verifier();
    // The real walk outside the store; inside its transaction, the case's.
    const pick = () => (w.tin.db.inTransaction ? inside(real()) : real());
    const verifier = () => ({ verifierContext: (id) => pick().verifierContext(id), lineGap: (id) => pick().lineGap(id) });
    const ask = asker(w, { request: async () => ({ ok: true, known: true, lineage: [at('oak', 'c-b')] }) }, { verifier, logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) } });
    const outcome = await ask.ensure('c-old');
    assert.deepEqual(outcome, { known: false, filled: false, reason, relayName: 'oak-test', note: lineageNote(reason, 'oak-test') }, label);
    if (reason === WHY.notAccepted) assert.equal(outcome.note, 'the relay "oak-test" that created it gave a line for its creating session that this relay does not accept', label);
    assert.equal(rawOrigin(w, 'tin', 'c-old'), raw, label);
    assert.equal(w.tin.db.inTransaction, false, label);
    assert.equal(logs.some((line) => /line not stored conv=.*: SQLITE_IOERR/.test(line)), label === 'walk throws', logs.join('\n'));
    assert.equal(logs.some((line) => /line filled/.test(line)), false, label);
  }
});

test('the outcomes of answers that are not stored are as they were: older, refused, offline, timed out, unknown there, a line of another relay', async () => {
  const reject = (error) => async () => { throw error; };
  const cases = [
    ['older', reject(expressMissing(LINE)), WHY.older],
    ['refused', reject(Object.assign(new Error('forbidden'), { status: 403 })), WHY.refused],
    ['offline', reject(refusedConnection()), WHY.unreachable],
    ['timed out', reject(timedOut()), WHY.unreachable],
    ['unknown there', async () => ({ ok: true, known: false, lineage: [] }), WHY.unknownThere],
    ['first entry on elm', async () => ({ ok: true, known: true, lineage: [at('elm', 'c-a')] }), WHY.notAccepted],
  ];
  for (const [label, request, reason] of cases) {
    const w = world();
    createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
    const raw = rawOrigin(w, 'tin', 'c-old');
    let asks = 0;
    const ask = asker(w, { request: (...args) => { asks += 1; return request(...args); } });
    const out = await ask.ensure('c-old');
    assert.deepEqual(out, { known: false, filled: false, reason, relayName: 'oak-test', note: lineageNote(reason, 'oak-test') }, label);
    if (reason === WHY.notAccepted) assert.equal(out.note, 'the relay "oak-test" that created it gave a line for its creating session that this relay does not accept', label);
    assert.equal(asks, 1, label);
    assert.equal(rawOrigin(w, 'tin', 'c-old'), raw, label);
  }
});

// ─── A gap at another row ────────────────────────────────────────────────────

// tin c-old ← oak c-b ← tin c-mid ← oak c-r: both tin sessions created before
// lines were recorded, so the walk of c-old stops at c-mid's gap.
function twoOld() {
  const w = world();
  createdBy(w, 'tin', 'c-mid', 'oak', 'c-r');
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  return w;
}

// oak answers by the session asked for; one `answers` does not hold is
// offline. Every ask is recorded, and `onAsk` sees it as it is made.
function answering(w, answers, asked, { onAsk = () => {}, ...options } = {}) {
  return asker(w, {
    request: async (entry, method, path, opts) => {
      const id = opts.body.args.conversationId;
      asked.push(id);
      onAsk(id, opts);
      if (!(id in answers)) throw refusedConnection();
      return { ok: true, known: true, lineage: answers[id] };
    },
  }, options);
}

const notAcceptedBy = (name) => ({ known: false, filled: false, reason: WHY.notAccepted, relayName: name, note: lineageNote(WHY.notAccepted, name) });

test('a tail behind a gap at another row is walked before it is kept: the gap row is filled first, and a tail tin\'s walk does not accept keeps nothing', async () => {
  // From a checker's probe: the walk stopped at c-mid's gap, the entries behind
  // it were stored unwalked, and the session stayed unknown for good.
  // An honest answer of eight entries cannot be told from the second tail:
  // a line that runs past LINEAGE_MAX ends with the too-long note.
  const tails = [
    ['a tin session tin has no row for', [at('tin', 'c-gone')], false],
    ['foreign entries past LINEAGE_MAX', Array.from({ length: 6 }, (_, i) => at('elm', `c-e${i}`)), true],
    ['the asking session again (a loop)', [at('tin', 'c-old')], false],
  ];
  for (const [label, tail, long] of tails) {
    const w = twoOld();
    const raw = rawOrigin(w, 'tin', 'c-old');
    const asked = [];
    const out = await answering(w, { 'c-b': [at('oak', 'c-b'), at('tin', 'c-mid'), ...tail], 'c-r': [at('oak', 'c-r')] }, asked).ensure('c-old');
    assert.deepEqual(out, long ? { ...notAcceptedBy('oak-test'), note: lineageNote(WHY.notAccepted, 'oak-test', { tooLong: true }) } : notAcceptedBy('oak-test'), label);
    if (!long) assert.equal(out.note, 'the relay "oak-test" that created it gave a line for its creating session that this relay does not accept', label);
    assert.deepEqual(asked, ['c-b', 'c-r'], label);
    assert.equal(rawOrigin(w, 'tin', 'c-old'), raw, label);
    assert.equal(w.tin.db.inTransaction, false, label);
    // c-mid's own line was honest and is kept.
    assert.deepEqual(originOf(w, 'tin', 'c-mid').lineage, [at('oak', 'c-r')], label);

    // oak answers its own walk now: the session's line is known.
    const again = [];
    assert.deepEqual(await answering(w, { 'c-b': [at('oak', 'c-b'), at('tin', 'c-mid')] }, again).ensure('c-old'), { known: true, filled: true }, label);
    assert.deepEqual(again, ['c-b'], label);
    assert.deepEqual(contextOf(w, 'tin', 'c-old').lineage, [at('tin', 'c-old'), at('oak', 'c-b'), at('tin', 'c-mid'), at('oak', 'c-r')], label);
  }
});

test('the honest line across a gap at another row: that row is filled outside the first row\'s write, then the line held is written and walked again', async () => {
  const w = twoOld();
  const asked = [];
  const during = [];
  const onAsk = (id) => {
    if (id === 'c-r') during.push({ inTransaction: w.tin.db.inTransaction, stored: 'lineage' in originOf(w, 'tin', 'c-old') });
  };
  const out = await answering(w, { 'c-b': [at('oak', 'c-b'), at('tin', 'c-mid')], 'c-r': [at('oak', 'c-r')] }, asked, { onAsk }).ensure('c-old');
  assert.deepEqual(out, { known: true, filled: true });
  // c-b asked once: the line held is written again, not asked for again.
  assert.deepEqual(asked, ['c-b', 'c-r']);
  assert.deepEqual(during, [{ inTransaction: false, stored: false }]);
  assert.deepEqual(originOf(w, 'tin', 'c-old').lineage, [at('oak', 'c-b'), at('tin', 'c-mid')]);
  assert.deepEqual(originOf(w, 'tin', 'c-mid').lineage, [at('oak', 'c-r')]);
  assert.deepEqual(contextOf(w, 'tin', 'c-old'), { conversationId: 'c-old', lineage: [at('tin', 'c-old'), at('oak', 'c-b'), at('tin', 'c-mid'), at('oak', 'c-r')], lineageUnknown: false });
});

test('a gap at another row that cannot be filled (its relay offline): nothing is stored, and a later call tries again', async () => {
  const w = twoOld();
  const raw = { old: rawOrigin(w, 'tin', 'c-old'), mid: rawOrigin(w, 'tin', 'c-mid') };
  const honest = { 'c-b': [at('oak', 'c-b'), at('tin', 'c-mid')], 'c-r': [at('oak', 'c-r')] };
  const asked = [];
  const out = await answering(w, { 'c-b': honest['c-b'] }, asked).ensure('c-old');
  assert.deepEqual(out, { known: false, filled: false, reason: WHY.unreachable, relayName: 'oak-test', note: lineageNote(WHY.unreachable, 'oak-test', { earlier: 'c-mid' }) });
  assert.deepEqual(asked, ['c-b', 'c-r']);
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw.old);
  assert.equal(rawOrigin(w, 'tin', 'c-mid'), raw.mid);
  assert.equal(w.tin.db.inTransaction, false);

  const again = [];
  assert.deepEqual(await answering(w, honest, again).ensure('c-old'), { known: true, filled: true });
  assert.deepEqual(again, ['c-b', 'c-r']);
});

test('gaps nested three rows deep: each row is asked for once within the one deadline, and the first row is kept only when its walk is known', async () => {
  // tin c-old ← oak c-b ← tin c-mid ← oak c-r ← tin c-low ← oak c-q, all three tin sessions old.
  const nested = () => {
    const w = twoOld();
    createdBy(w, 'tin', 'c-low', 'oak', 'c-q');
    return w;
  };
  const answers = { 'c-b': [at('oak', 'c-b'), at('tin', 'c-mid')], 'c-r': [at('oak', 'c-r'), at('tin', 'c-low')], 'c-q': [at('oak', 'c-q')] };
  const rows = ['c-old', 'c-mid', 'c-low'];

  // The third row is filled: all three are known.
  const w = nested();
  const asked = [];
  assert.deepEqual(await answering(w, answers, asked).ensure('c-old'), { known: true, filled: true });
  assert.deepEqual(asked, ['c-b', 'c-r', 'c-q']);
  assert.deepEqual(contextOf(w, 'tin', 'c-old').lineage, [at('tin', 'c-old'), at('oak', 'c-b'), at('tin', 'c-mid'), at('oak', 'c-r'), at('tin', 'c-low'), at('oak', 'c-q')]);

  // The third row cannot be filled: nothing is stored on any of them.
  const v = nested();
  const before = rows.map((id) => rawOrigin(v, 'tin', id));
  const tried = [];
  const noThird = { 'c-b': answers['c-b'], 'c-r': answers['c-r'] };
  assert.deepEqual(await answering(v, noThird, tried).ensure('c-old'), { known: false, filled: false, reason: WHY.unreachable, relayName: 'oak-test', note: lineageNote(WHY.unreachable, 'oak-test', { earlier: 'c-low' }) });
  assert.deepEqual(tried, ['c-b', 'c-r', 'c-q']);
  assert.deepEqual(rows.map((id) => rawOrigin(v, 'tin', id)), before);

  // Each ask takes three seconds: the nested rows share the first ask's
  // deadline, so the third is never asked and nothing is stored.
  const u = nested();
  const clock = { at: Date.parse('2026-12-01T10:00:00.000Z') };
  const slow = [];
  const timeouts = [];
  const onAsk = (id, opts) => {
    timeouts.push(opts.timeoutMs);
    clock.at += 3_000;
  };
  const late = await answering(u, answers, slow, { onAsk, now: () => clock.at }).ensure('c-old');
  assert.deepEqual(late, { known: false, filled: false, reason: WHY.unreachable, relayName: 'oak-test', note: lineageNote(WHY.unreachable, 'oak-test', { earlier: 'c-low' }) });
  assert.deepEqual(slow, ['c-b', 'c-r']);
  assert.deepEqual(timeouts, [PROJECT_LINEAGE_TIMEOUT_MS, PROJECT_LINEAGE_TIMEOUT_MS - 3_000]);
  assert.deepEqual(rows.map((id) => 'lineage' in originOf(u, 'tin', id)), [false, false, false]);
});

test('a gap row whose walk leads back to a row tried already ends not accepted, each row asked for once', async () => {
  // oak's line for c-b names tin's c-mid; its line for c-r names tin's c-old,
  // the row being filled: each walk waits on the other.
  const w = twoOld();
  const raw = { old: rawOrigin(w, 'tin', 'c-old'), mid: rawOrigin(w, 'tin', 'c-mid') };
  const asked = [];
  const started = Date.now();
  const out = await answering(w, { 'c-b': [at('oak', 'c-b'), at('tin', 'c-mid')], 'c-r': [at('oak', 'c-r'), at('tin', 'c-old')] }, asked, { timeoutMs: 200 }).ensure('c-old');
  assert.deepEqual(out, { ...notAcceptedBy('oak-test'), note: lineageNote(WHY.notAccepted, 'oak-test', { earlier: 'c-mid' }) });
  assert.deepEqual(asked, ['c-b', 'c-r']);
  assert.ok(Date.now() - started < 2000);
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw.old);
  assert.equal(rawOrigin(w, 'tin', 'c-mid'), raw.mid);
  assert.equal(w.tin.db.inTransaction, false);
});

test('a write that throws (a busy database) keeps nothing and is not taken for oak\'s answer: offline-like, asked again next time', async () => {
  const w = world();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  const raw = rawOrigin(w, 'tin', 'c-old');
  const real = w.tin.db;
  const busy = {
    prepare: (sql) => (/^UPDATE conversations/.test(sql) ? { run: () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); } } : real.prepare(sql)),
    transaction: (fn) => real.transaction(fn),
  };
  const logs = [];
  const asked = [];
  const out = await answering(w, { 'c-b': [at('oak', 'c-b')] }, asked, { db: busy, logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) } }).ensure('c-old');
  assert.deepEqual(out, { known: false, filled: false, reason: WHY.unreachable, relayName: 'oak-test', note: lineageNote(WHY.unreachable, 'oak-test') });
  assert.deepEqual(asked, ['c-b']);
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw);
  assert.equal(real.inTransaction, false);
  assert.ok(logs.some((line) => /line not stored conv=.*: SQLITE_BUSY/.test(line)), logs.join('\n'));

  const again = [];
  assert.deepEqual(await answering(w, { 'c-b': [at('oak', 'c-b')] }, again).ensure('c-old'), { known: true, filled: true });
  assert.deepEqual(again, ['c-b']);
});

test('a line that lands on the row between the walk and the request is read again: nobody is asked', async () => {
  const w = world();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  const real = () => w.tin.parts.verifier();
  const landed = { ...originOf(w, 'tin', 'c-old'), lineage: [at('oak', 'c-b')] };
  // Another call stores the honest line just after this one's walk named the gap.
  const verifier = () => ({
    verifierContext: (id) => real().verifierContext(id),
    lineGap: (id) => {
      const gap = real().lineGap(id);
      if (gap) setOrigin(w, 'tin', gap.conversationId, landed);
      return gap;
    },
  });
  const asked = [];
  assert.deepEqual(await answering(w, { 'c-b': [at('oak', 'c-b'), at('tin', 'c-gone')] }, asked, { verifier }).ensure('c-old'), { known: true, filled: true });
  assert.deepEqual(asked, []);
  assert.deepEqual(originOf(w, 'tin', 'c-old'), landed);
});

// ─── One budget per call ─────────────────────────────────────────────────────

// tin t0 ← oak o0 ← tin t1 ← oak o1 ← … ← tin t(n-1) ← oak o(n-1): every tin
// row created before lines were recorded, and oak answers each one honestly.
function oldChain(n) {
  const w = world();
  const rows = Array.from({ length: n }, (_, i) => `t${i}`);
  rows.forEach((row, i) => createdBy(w, 'tin', row, 'oak', `o${i}`));
  const answers = Object.fromEntries(rows.map((_, i) => [`o${i}`, i + 1 < n ? [at('oak', `o${i}`), at('tin', rows[i + 1])] : [at('oak', `o${i}`)]]));
  return { w, rows, answers };
}

// tin's database with its store rounds (the compare-and-set writes) counted.
function countingStores(w) {
  const real = w.tin.db;
  const count = { stores: 0 };
  const db = {
    prepare: (sql) => {
      const stmt = real.prepare(sql);
      if (!/^UPDATE conversations/.test(sql)) return stmt;
      return { run: (...args) => { count.stores += 1; return stmt.run(...args); } };
    },
    transaction: (fn) => real.transaction(fn),
  };
  return { db, count };
}

const ROUNDS = LINEAGE_MAX + 1;
const tooLong = (relayName) => ({ known: false, filled: false, reason: WHY.notAccepted, relayName, note: lineageNote(WHY.notAccepted, relayName, { tooLong: true }) });

test('one call asks at most LINEAGE_MAX + 1 times however long the chain of old rows: a chain of twelve stores nothing, and a second call is bounded the same', async () => {
  // From an independent check: each row's ask counted against its own loop,
  // so twelve old rows took twelve asks in one call.
  const { w, rows, answers } = oldChain(12);
  const before = rows.map((id) => rawOrigin(w, 'tin', id));
  const { db, count } = countingStores(w);
  const asked = [];
  const ask = answering(w, answers, asked, { db });
  const out = await ask.ensure('t0');
  assert.deepEqual(out, tooLong('oak-test'));
  assert.equal(out.note, 'this session\'s line goes through more sessions created before lines were recorded than one line can hold, so this relay cannot check it');
  assert.equal(asked.length <= ROUNDS, true, asked.join());
  assert.deepEqual(asked, rows.slice(0, ROUNDS).map((_, i) => `o${i}`));
  assert.equal(count.stores <= 2 * ROUNDS, true, `stores ${count.stores}`);
  assert.deepEqual(rows.map((id) => rawOrigin(w, 'tin', id)), before);
  assert.equal(w.tin.db.inTransaction, false);

  // The line is no shorter the next time: bounded again, nothing stored, the same answer.
  const again = [];
  assert.deepEqual(await answering(w, answers, again).ensure('t0'), tooLong('oak-test'));
  assert.equal(again.length <= ROUNDS, true, again.join());
  assert.deepEqual(rows.map((id) => rawOrigin(w, 'tin', id)), before);
});

test('the rows a call fills further on spend from its one budget: a chain reached past a line bound at creation ends within it too', async () => {
  // tin g was created with its line bound (oak og, tin t0); t0 starts a chain of ten old rows.
  const { w, rows, answers } = oldChain(10);
  createdBy(w, 'tin', 'g', 'oak', 'og');
  setOrigin(w, 'tin', 'g', { ...originOf(w, 'tin', 'g'), lineage: [at('oak', 'og'), at('tin', 't0')] });
  const before = ['g', ...rows].map((id) => rawOrigin(w, 'tin', id));
  const asked = [];
  assert.deepEqual(await answering(w, answers, asked).ensure('g'), tooLong('oak-test'));
  assert.equal(asked.length <= ROUNDS, true, asked.join());
  assert.equal(asked.includes('og'), false);
  assert.deepEqual(['g', ...rows].map((id) => rawOrigin(w, 'tin', id)), before);
});

test('the longest chain of old rows a line can hold is filled in one call; its store rounds take no round of the budget', async () => {
  // Four old rows: tin t0, oak o0, … tin t3, oak o3 are the eight entries of LINEAGE_MAX.
  assert.equal(LINEAGE_MAX, 8);
  const { w, rows, answers } = oldChain(4);
  const { db, count } = countingStores(w);
  const asked = [];
  assert.deepEqual(await answering(w, answers, asked, { db }).ensure('t0'), { known: true, filled: true });
  assert.deepEqual(asked, ['o0', 'o1', 'o2', 'o3']);
  // Four first writes, three written again with the line held.
  assert.equal(count.stores, 7);
  assert.equal(count.stores <= 2 * ROUNDS, true);
  assert.deepEqual(contextOf(w, 'tin', 't0').lineage, rows.flatMap((row, i) => [at('tin', row), at('oak', `o${i}`)]));
  assert.equal(w.tin.db.inTransaction, false);
});

// ─── Two calls that cross ────────────────────────────────────────────────────

test('two calls that each wait on a row of the other end at their own deadlines: nothing stored, no transaction left, the next honest call is known', async (t) => {
  // From an independent check: c-old's line runs through c-mid and c-mid's
  // back through c-old, asked by two calls at once on one database.
  //
  // On a clock the test moves: the answers take 40 ms and each call has
  // 300 ms, so "at its own deadline" is read off that clock (not yet at
  // 299 ms, ended at 300 ms) and not off how long the host took.
  const w = twoOld();
  const raw = { old: rawOrigin(w, 'tin', 'c-old'), mid: rawOrigin(w, 'tin', 'c-mid') };
  const crossing = { 'c-b': [at('oak', 'c-b'), at('tin', 'c-mid')], 'c-r': [at('oak', 'c-r'), at('tin', 'c-old')] };
  const asked = [];
  const ask = asker(w, {
    request: (entry, method, path, opts) => {
      const id = opts.body.args.conversationId;
      asked.push(id);
      return new Promise((resolve) => { setTimeout(() => resolve({ ok: true, known: true, lineage: crossing[id] }), 40); });
    },
  }, { timeoutMs: 300 });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  // What the calls do after a timer fires, run to its end (setImmediate is
  // not on the test's clock).
  const settledWork = () => new Promise((resolve) => { setImmediate(resolve); });
  const ended = [null, null];
  for (const [index, id] of ['c-old', 'c-mid'].entries()) ask.ensure(id).then((out) => { ended[index] = out; });
  // Both answers are in: each call now waits on the row the other asked for.
  t.mock.timers.tick(40);
  await settledWork();
  assert.deepEqual(asked.toSorted(), ['c-b', 'c-r']);
  assert.deepEqual(ended, [null, null], 'a call ended before it waited on the other');
  // One millisecond before the deadline both still wait.
  t.mock.timers.tick(259);
  await settledWork();
  assert.deepEqual(ended, [null, null], 'a call ended before its own deadline');
  // At the deadline both end: neither waits for the other any longer.
  t.mock.timers.tick(1);
  await settledWork();
  assert.equal(ended.includes(null), false, 'a call waited on the other past its own deadline');
  t.mock.timers.reset();
  assert.deepEqual(ended.map((out) => [out.known, out.reason]), [[false, WHY.unreachable], [false, WHY.unreachable]]);
  assert.deepEqual(asked.sort(), ['c-b', 'c-r']);
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw.old);
  assert.equal(rawOrigin(w, 'tin', 'c-mid'), raw.mid);
  assert.equal(w.tin.db.inTransaction, false);

  const again = [];
  assert.deepEqual(await answering(w, { 'c-b': crossing['c-b'], 'c-r': [at('oak', 'c-r')] }, again).ensure('c-old'), { known: true, filled: true });
  assert.deepEqual(again, ['c-b', 'c-r']);
});

// oak answers honestly from `answers`; the first ask for `held` is held
// `ms` before it is answered, and `reached` resolves when it is made.
function holding(w, answers, asked, held, ms = 50) {
  let reach;
  const reached = new Promise((resolve) => { reach = resolve; });
  let holds = 1;
  const ask = asker(w, {
    request: async (entry, method, path, opts) => {
      const id = opts.body.args.conversationId;
      asked.push(id);
      if (id === held && holds > 0) {
        holds -= 1;
        reach();
        await new Promise((resolve) => { setTimeout(resolve, ms); });
      }
      return { ok: true, known: true, lineage: answers[id] };
    },
  });
  return { ask, reached };
}
const asks = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `o${from + i}`);

test('a call that waited on a request of another call that ran out of rounds asks for that row itself, from its own budget', async () => {
  // From an independent check: ensure(t8) waited on ensure(t0)'s request for
  // t8 and took that call's running out of rounds for its own, though t8's
  // line (t8 o8 … t11 o11) is eight entries and known alone.
  const { w, answers } = oldChain(12);
  const asked = [];
  const { ask, reached } = holding(w, answers, asked, 'o8');
  const B = ask.ensure('t0');
  await reached;
  const A = ask.ensure('t8');
  const [b, a] = await Promise.all([B, A]);
  assert.deepEqual(b, tooLong('oak-test'));
  assert.deepEqual(asked.slice(0, ROUNDS), asks(0, 8), 'the first call\'s nine rounds');
  assert.deepEqual(a, { known: true, filled: true });
  const own = asked.slice(ROUNDS);
  assert.deepEqual(own, asks(8, 11));
  assert.equal(own.length <= ROUNDS, true);
  assert.equal(contextOf(w, 'tin', 't8').lineageUnknown, false);
  assert.equal(w.tin.db.inTransaction, false);
});

test('the wait on another call\'s request takes a round of the waiting call\'s own budget', async () => {
  // ensure(t0) asks for t0, waits on ensure(t1)'s request for t1 (a round),
  // and after that call ran out asks for t1 … t7 itself: eight asks in nine rounds.
  const { w, answers } = oldChain(12);
  const asked = [];
  const { ask, reached } = holding(w, answers, asked, 'o1');
  const B = ask.ensure('t1');
  await reached;
  const A = ask.ensure('t0');
  const [a, b] = await Promise.all([A, B]);
  assert.deepEqual(b, tooLong('oak-test'));
  assert.deepEqual(a, tooLong('oak-test'));
  assert.deepEqual(asked, ['o1', 'o0', ...asks(2, 9), ...asks(1, 7)]);
  assert.equal(asked.length - ROUNDS, 8, 'the waiting call\'s own asks');
  assert.equal(w.tin.db.inTransaction, false);
});

test('a line that runs past LINEAGE_MAX within one call ends with the too-long note: no honest answer on it is blamed', async () => {
  // From an independent check: t8's line was walked known in the call, then
  // t7's ran past LINEAGE_MAX and the note said oak's honest answer was not accepted.
  const { w, rows, answers } = oldChain(12);
  assert.deepEqual(await answering(w, answers, []).ensure('t9'), { known: true, filled: true });
  const before = rows.map((id) => rawOrigin(w, 'tin', id));
  const asked = [];
  const out = await answering(w, answers, asked).ensure('t0');
  assert.deepEqual(out, tooLong('oak-test'));
  assert.doesNotMatch(out.note, /earlier session|does not accept/);
  assert.deepEqual(asked, asks(0, 8));
  assert.deepEqual(rows.filter((id, i) => rawOrigin(w, 'tin', id) !== before[i]), ['t8']);
  assert.equal(contextOf(w, 'tin', 't8').lineageUnknown, false);
  assert.equal(w.tin.db.inTransaction, false);

  const again = [];
  assert.deepEqual(await answering(w, answers, again).ensure('t0'), tooLong('oak-test'));
  assert.deepEqual(again, asks(0, 7));
});

test('a walk that stops at exactly LINEAGE_MAX entries on a row tin has not, or on a loop, is refused as before; a ninth entry that is a row here runs past', async () => {
  // c-old, c-b and six elm sessions are the eight entries; oak's answer then names one more tin session.
  const elm = Array.from({ length: 6 }, (_, i) => at('elm', `c-e${i}`));
  for (const [label, last, long] of [['no row for it', 'c-gone', false], ['the asking session (a loop)', 'c-old', false], ['a row tin has', 'c-x', true]]) {
    const w = world();
    createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
    addConversation(w.tin.db, 'c-x');
    const raw = rawOrigin(w, 'tin', 'c-old');
    const asked = [];
    const out = await answering(w, { 'c-b': [at('oak', 'c-b'), ...elm, at('tin', last)] }, asked).ensure('c-old');
    assert.deepEqual(out, long ? tooLong('oak-test') : notAcceptedBy('oak-test'), label);
    if (!long) assert.equal(out.note, 'the relay "oak-test" that created it gave a line for its creating session that this relay does not accept', label);
    assert.deepEqual(asked, ['c-b'], label);
    assert.equal(rawOrigin(w, 'tin', 'c-old'), raw, label);
    assert.equal(w.tin.db.inTransaction, false, label);
  }
});

// `id` on tin, created by tin's own session `creatorId` (a local origin).
const createdHere = (w, id, creatorId) => {
  addConversation(w.tin.db, id);
  setOrigin(w, 'tin', id, { local: true, conversationId: creatorId });
};

test('the note follows why the walk stopped, also when it stops on a tin row\'s own line: a missing row or a loop is refused, a line past LINEAGE_MAX is too long', async () => {
  // From an independent check: the stop was inferred from the entry count
  // and the answer alone, so a stop reached through c-x's own line swapped
  // the too-long note and the refusal.
  const elm = Array.from({ length: 5 }, (_, i) => at('elm', `c-e${i}`));
  const cases = [
    // c-old, c-b, five elm sessions and c-x are the eight entries; c-x's creator is no row here.
    ['missing', [at('oak', 'c-b'), ...elm, at('tin', 'c-x')], (w) => createdHere(w, 'c-x', 'c-gone'), false],
    // c-x's creator is c-old, walked already: a loop.
    ['loop', [at('oak', 'c-b'), ...elm, at('tin', 'c-x')], (w) => createdHere(w, 'c-x', 'c-old'), false],
    // c-x's own line (c-y1 … c-y6) runs past LINEAGE_MAX before the walk reaches c-gone.
    ['overflow', [at('oak', 'c-b'), at('tin', 'c-x'), at('tin', 'c-gone')], (w) => {
      createdHere(w, 'c-x', 'c-y1');
      for (let i = 1; i < 6; i += 1) createdHere(w, `c-y${i}`, `c-y${i + 1}`);
      addConversation(w.tin.db, 'c-y6');
    }, true],
    // c-x's own line (c-y1 … c-y5) fills the eight entries; c-y5's creator, oak's
    // c-z, has no line: the walk overflows first, and that is the stop it names.
    ['overflow', [at('oak', 'c-b'), at('tin', 'c-x')], (w) => {
      createdHere(w, 'c-x', 'c-y1');
      for (let i = 1; i < 5; i += 1) createdHere(w, `c-y${i}`, `c-y${i + 1}`);
      createdBy(w, 'tin', 'c-y5', 'oak', 'c-z');
    }, true],
  ];
  for (const [stop, line, rows, long] of cases) {
    const w = world();
    createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
    rows(w);
    const raw = rawOrigin(w, 'tin', 'c-old');
    const asked = [];
    const out = await answering(w, { 'c-b': line }, asked).ensure('c-old');
    assert.deepEqual(out, long ? tooLong('oak-test') : notAcceptedBy('oak-test'), stop);
    if (!long) assert.equal(out.note, 'the relay "oak-test" that created it gave a line for its creating session that this relay does not accept', stop);
    assert.deepEqual(asked, ['c-b'], stop);
    assert.equal(rawOrigin(w, 'tin', 'c-old'), raw, stop);
    assert.equal(w.tin.db.inTransaction, false, stop);

    // The walk itself names the stop: the line put in place, as the store tries it.
    setOrigin(w, 'tin', 'c-old', { ...JSON.parse(raw), lineage: line });
    const context = contextOf(w, 'tin', 'c-old');
    assert.equal(context.lineageUnknown, true, stop);
    assert.equal(context.lineage.length, LINEAGE_MAX, stop);
    assert.equal(w.tin.parts.verifier().lineStop('c-old'), stop);
  }
});

test('the walk names its stop: none on a known line, a missing row, a loop, a line past LINEAGE_MAX, a bound origin without a line, an origin it cannot read', () => {
  const w = world();
  addConversation(w.tin.db, 'c-known');
  createdHere(w, 'c-orphan', 'c-gone');
  createdHere(w, 'c-ring1', 'c-ring2');
  createdHere(w, 'c-ring2', 'c-ring1');
  createdHere(w, 'c-l0', 'c-l1');
  for (let i = 1; i < LINEAGE_MAX; i += 1) createdHere(w, `c-l${i}`, `c-l${i + 1}`);
  addConversation(w.tin.db, `c-l${LINEAGE_MAX}`);
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  // c-m0 ← c-m1 … c-m7 (eight entries), c-m7 created by oak's c-z without a line.
  for (let i = 0; i < LINEAGE_MAX - 1; i += 1) createdHere(w, `c-m${i}`, `c-m${i + 1}`);
  createdBy(w, 'tin', `c-m${LINEAGE_MAX - 1}`, 'oak', 'c-z');
  addConversation(w.tin.db, 'c-unbound');
  setOrigin(w, 'tin', 'c-unbound', { relayId: IDS.oak, conversationId: 'c-b', verified: false });
  addConversation(w.tin.db, 'c-garbled');
  w.tin.db.prepare('UPDATE conversations SET origin_json = ? WHERE id = ?').run('{not json', 'c-garbled');
  addConversation(w.tin.db, 'c-badline');
  setOrigin(w, 'tin', 'c-badline', { relayId: IDS.oak, conversationId: 'c-b', verified: true, entryId: 'r-oak', epoch: 0, lineage: 'not a line' });
  const stopOf = (id) => w.tin.parts.verifier().lineStop(id);
  assert.equal(stopOf('c-known'), null);
  assert.equal(stopOf('c-orphan'), 'missing');
  assert.equal(stopOf('c-none'), 'missing');
  assert.equal(stopOf('c-ring1'), 'loop');
  assert.equal(stopOf('c-l0'), 'overflow');
  assert.equal(stopOf('c-l1'), null, 'eight entries are held');
  assert.equal(stopOf('c-old'), 'no_line');
  // The first stop is kept: c-z overflows the full line before its missing line is seen.
  assert.equal(stopOf('c-m0'), 'overflow');
  assert.equal(stopOf('c-m1'), 'no_line', 'c-z is the eighth entry');
  assert.equal(stopOf('c-unbound'), 'unread');
  assert.equal(stopOf('c-garbled'), 'unread');
  assert.equal(stopOf('c-badline'), 'unread');
});

// ─── The note names the row that failed ──────────────────────────────────────

// tin c-old ← elm c-b ← tin c-mid ← oak c-r: c-old's creator is elm, c-mid's is oak.
function twoCreators() {
  const w = world();
  createdBy(w, 'tin', 'c-mid', 'oak', 'c-r');
  createdBy(w, 'tin', 'c-old', 'elm', 'c-b');
  return w;
}

test('an earlier session whose relay is offline is named in the note with that relay, not the calling session\'s creator', async () => {
  const w = twoCreators();
  const asked = [];
  const out = await answering(w, { 'c-b': [at('elm', 'c-b'), at('tin', 'c-mid')] }, asked).ensure('c-old');
  assert.deepEqual(out, { known: false, filled: false, reason: WHY.unreachable, relayName: 'oak-test', note: lineageNote(WHY.unreachable, 'oak-test', { earlier: 'c-mid' }) });
  assert.equal(out.note, 'the relay "oak-test" that created the earlier session c-mid on this session\'s line did not answer for the line of its creating session (offline or not reachable); the next call asks again');
  assert.doesNotMatch(out.note, /elm-test/);
  assert.deepEqual(asked, ['c-b', 'c-r']);
});

test('the same failure reached through another call\'s request for that row names the earlier session too', async () => {
  const w = twoCreators();
  const asked = [];
  const ask = asker(w, {
    request: async (entry, method, path, opts) => {
      const id = opts.body.args.conversationId;
      asked.push(id);
      if (id === 'c-b') return { ok: true, known: true, lineage: [at('elm', 'c-b'), at('tin', 'c-mid')] };
      await new Promise((resolve) => { setTimeout(resolve, 40); });
      throw refusedConnection();
    },
  });
  // c-mid's own call asks oak first; c-old's call reaches c-mid and waits on that request.
  const mid = ask.ensure('c-mid');
  const old = ask.ensure('c-old');
  assert.deepEqual(await mid, { known: false, filled: false, reason: WHY.unreachable, relayName: 'oak-test', note: lineageNote(WHY.unreachable, 'oak-test') });
  assert.deepEqual(await old, { known: false, filled: false, reason: WHY.unreachable, relayName: 'oak-test', note: lineageNote(WHY.unreachable, 'oak-test', { earlier: 'c-mid' }) });
  assert.deepEqual(asked, ['c-r', 'c-b'], 'c-r asked once');
});

test('the note names an earlier session by its short id, without quotes or line breaks', () => {
  assert.equal(lineageNote(WHY.older, 'oak', { earlier: '"abcdefghijkl' }), 'the relay "oak" that created the earlier session abcdefgh on this session\'s line runs an older OAR that does not give a session\'s line; it can once it is updated');
  assert.equal(lineageNote(WHY.refused, '', { earlier: 'c-mid' }), 'the relay that created the earlier session c-mid on this session\'s line does not accept this request (inbound off or not paired)');
  assert.equal(lineageNote(WHY.refused, 'oak'), 'the relay "oak" that created it does not accept this request (inbound off or not paired)');
});

// ─── This relay's own read fails ─────────────────────────────────────────────

test('the read of a row\'s origin throws before anything is asked: offline-like, nothing stored, and the next call asks and stores', async () => {
  const w = world();
  createdBy(w, 'tin', 'c-old', 'oak', 'c-b');
  const raw = rawOrigin(w, 'tin', 'c-old');
  const real = w.tin.db;
  let throws = 1;
  const db = {
    prepare: (sql) => {
      const stmt = real.prepare(sql);
      if (!/^SELECT origin_json/.test(sql)) return stmt;
      return {
        get: (...args) => {
          if (throws > 0) {
            throws -= 1;
            throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
          }
          return stmt.get(...args);
        },
      };
    },
    transaction: (fn) => real.transaction(fn),
  };
  const asked = [];
  const ask = answering(w, { 'c-b': [at('oak', 'c-b')] }, asked, { db });
  assert.deepEqual(await ask.ensure('c-old'), { known: false, filled: false, reason: WHY.unreachable, relayName: 'oak-test', note: lineageNote(WHY.unreachable, 'oak-test') });
  assert.deepEqual(asked, []);
  assert.equal(rawOrigin(w, 'tin', 'c-old'), raw);
  assert.equal(real.inTransaction, false);

  assert.deepEqual(await ask.ensure('c-old'), { known: true, filled: true });
  assert.deepEqual(asked, ['c-b']);
  assert.deepEqual(originOf(w, 'tin', 'c-old').lineage, [at('oak', 'c-b')]);
});

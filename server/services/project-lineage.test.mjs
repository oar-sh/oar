import test from 'node:test';
import assert from 'node:assert/strict';

import { LINEAGE_MAX, REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { PROJECT_LINEAGE_REASONS as WHY, PROJECT_LINEAGE_TIMEOUT_MS, createProjectLineage } from './project-lineage.mjs';
import { COMMIT, IDS, addConversation, expressMissing, world } from './project-move-test-harness.mjs';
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

  for (const conversationId of ['', 'has space', 'x'.repeat(201), 7]) {
    const bad = await w.oak.peerFrom('tin', 'session_lineage', { args: { conversationId } });
    assert.equal(bad.status, 400, String(conversationId));
    assert.equal(bad.body.code, E.invalid);
  }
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

  // The origin changed between the read and the answer: left alone.
  createdBy(w, 'tin', 'c-raced', 'oak', 'c-b');
  const changed = { ...originOf(w, 'tin', 'c-raced'), hops: 2 };
  const racing = asker(w, { request: async () => { setOrigin(w, 'tin', 'c-raced', changed); return { ok: true, known: true, lineage: [at('oak', 'c-b')] }; } });
  const raced = await racing.ensure('c-raced');
  assert.equal(raced.known, false);
  assert.deepEqual(originOf(w, 'tin', 'c-raced'), changed);

  // A throwing client or verifier: ensure never throws.
  const broken = asker(w, { request: () => { throw new Error('sync'); } });
  assert.equal((await broken.ensure('c-raced')).known, false);
  const blind = createProjectLineage({ db: w.tin.db, verifier: () => { throw new Error('no verifier'); }, registry: w.tin.registry, client, logger: { log() {}, warn() {} } });
  assert.deepEqual(await blind.ensure('c-old'), { known: false, filled: false });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { LINEAGE_MAX, normalizeRemoteRelayOrigin } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { createProjectVerifier } from './project-verifier.mjs';
import { markRemoteRelayLoopbackRequest, readRemoteRelayRequest } from './remote-relay-inbound.mjs';
import { agentPrincipal, asPeer, withPrincipal } from './relay-principal-test-harness.mjs';
import {
  PROJECT_REF_UNAVAILABLE,
  createSessionProjectRefs,
  creatorLineageField,
  milestoneIn,
  milestonePart,
  milestoneSettled,
  planProjectRefUpdate,
  projectBootstrapFields,
  projectCreateOutcome,
  projectRefAnswer,
  projectRefField,
  projectRefRefusal,
  projectSettingField,
  readProjectRef,
  requestedProjectRef,
} from './session-project-ref.mjs';

// Invented relays and sessions only.
const RELAY_A = 'relay-a-instance';
const RELAY_B = 'relay-b-instance';
const E = PROJECT_ERRORS;
const NOW = Date.parse('2026-12-01T10:00:00Z');
const AT = '2026-12-01T10:00:00.000Z';
const owner = { kind: 'person' };
const ENTRY_A = { id: 'entry-relay-a', relayId: RELAY_A, name: 'relay A', url: 'https://relay-a.example.test', epoch: 2 };

function database() {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

function addConversation(db, id, { from = null } = {}) {
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, compacted_from) VALUES (?, 'Chat', ?, ?, ?)`)
    .run(id, AT, AT, from);
  if (from) db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run(id, from);
}

const storedOrigin = (db, id) => JSON.parse(db.prepare('SELECT origin_json FROM conversations WHERE id = ?').get(id).origin_json);
const storedRef = (db, id) => db.prepare('SELECT project_ref_json AS ref FROM conversations WHERE id = ?').get(id).ref;

// A relay's projects: alpha (slices s1, s2), beta (b1), a draft and an archived one.
function withProjects(db, selfRelayId) {
  const service = createProjectService({ db, selfRelayId, now: () => NOW });
  service.createProject(owner, { key: 'alpha', name: 'Alpha', repo: { url: 'https://example.com/demo.git', branch: 'main' } });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  service.createProject(owner, { key: 'beta', name: 'Beta' });
  service.addMilestone(owner, 'beta', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'beta', { milestone: 'm1', key: 'b1', title: 'Other' });
  service.createProject(owner, { key: 'gamma', name: 'Gamma', state: 'draft' });
  service.createProject(owner, { key: 'delta', name: 'Delta' });
  service.updateProject(owner, 'delta', { archived: true });
  return service;
}

const projectIdOf = (service, key) => service.readProject(key).project.id;

// The actor the project service gets for a session of `relayId`.
function sessionActor(verifier, relayId, conversationId) {
  const context = verifier.verifierContext(conversationId);
  return {
    kind: 'agent', relayId, conversationId: context.conversationId, relayName: 'relay B', calledAs: conversationId, rights: [],
    lineage: context.lineage, lineageUnknown: context.lineageUnknown,
  };
}

const peerActor = (relayId, conversationId) => ({
  kind: 'peer', relayId, conversationId, relayName: 'relay A', rights: [], lineage: [{ relayId, conversationId }],
});

function implementedBy(service, actor) {
  service.setSliceState(actor, 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(actor, 'alpha', 's1', { state: 'implemented', commit: 'c'.repeat(40) });
}

const verifyAs = (service, actor) => service.setSliceState(actor, 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests' });
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

// ─── The creator's lineage across relays ─────────────────────────────────────

test('a lineage reaches the verifier: a session another relay created reads as its creator, not as unknown', () => {
  // Relay A: the session that creates.
  const dbA = database();
  addConversation(dbA, 'conv-maker');
  const refsA = createSessionProjectRefs({ db: dbA, selfRelayId: () => RELAY_A });
  const lineage = refsA.creatorLineage('conv-maker');
  assert.deepEqual(lineage, [{ relayId: RELAY_A, conversationId: 'conv-maker' }]);
  assert.deepEqual(creatorLineageField(refsA, 'conv-maker'), { lineage });

  // Relay B: the bootstrap A's key signed, stored as the routes store it.
  const dbB = database();
  const projectsB = withProjects(dbB, RELAY_B);
  addConversation(dbB, 'conv-child');
  const req = asPeer({ headers: {}, body: { origin: { relayId: RELAY_A, conversationId: 'conv-maker', hops: 1, lineage } } }, ENTRY_A);
  const read = readRemoteRelayRequest(req, { inboundEnabled: () => true, listRelays: () => [] });
  assert.equal(read.verified, true);
  createRemoteRelayRepository(dbB).setConversationOrigin('conv-child', read.origin);
  assert.deepEqual(storedOrigin(dbB, 'conv-child').lineage, lineage);

  const verifierB = createProjectVerifier({ db: dbB, selfRelayId: RELAY_B });
  const context = verifierB.verifierContext('conv-child');
  assert.equal(context.lineageUnknown, false);
  assert.deepEqual(context.lineage.map((entry) => `${entry.relayId}/${entry.conversationId}`), [`${RELAY_B}/conv-child`, `${RELAY_A}/conv-maker`]);

  // The creator implemented the slice over the pairing; its child may not verify it.
  implementedBy(projectsB, peerActor(RELAY_A, 'conv-maker'));
  assert.throws(() => verifyAs(projectsB, sessionActor(verifierB, RELAY_B, 'conv-child')), code(E.sameSession));

  // The same bootstrap without the lineage: the creator's line is not known.
  addConversation(dbB, 'conv-orphan');
  const bare = readRemoteRelayRequest(asPeer({ headers: {}, body: { origin: { relayId: RELAY_A, conversationId: 'conv-maker' } } }, ENTRY_A), { inboundEnabled: () => true });
  createRemoteRelayRepository(dbB).setConversationOrigin('conv-orphan', bare.origin);
  assert.throws(() => verifyAs(projectsB, sessionActor(verifierB, RELAY_B, 'conv-orphan')), code(E.lineageUnknown));
});

test('the loopback\'s own agent keeps the lineage it sent', () => {
  const lineage = [{ relayId: RELAY_A, conversationId: 'conv-maker' }];
  const req = withPrincipal(markRemoteRelayLoopbackRequest({ headers: {}, body: { origin: { local: true, relayId: RELAY_A, conversationId: 'conv-maker', lineage } } }), agentPrincipal('conv-maker'));
  const read = readRemoteRelayRequest(req, { inboundEnabled: () => true });
  assert.equal(read.local, true);
  assert.deepEqual(read.origin.lineage, lineage);
});

test('the origin normalizer keeps a valid lineage on a bound origin and drops a malformed one', () => {
  const entry = (n) => ({ relayId: RELAY_A, conversationId: `conv-${n}` });
  const full = Array.from({ length: LINEAGE_MAX }, (_, n) => entry(n));
  const peer = (lineage) => normalizeRemoteRelayOrigin({ relayId: RELAY_A, conversationId: 'conv-0', verified: true, entryId: 'entry-relay-a', lineage }, { trusted: true });
  assert.deepEqual(peer(full).lineage, full);
  assert.deepEqual(normalizeRemoteRelayOrigin({ local: true, relayId: RELAY_A, conversationId: 'conv-0', lineage: full }, { trusted: true }).lineage, full);

  const malformed = [
    [...full, entry(LINEAGE_MAX)],
    [{ relayId: RELAY_A, conversationId: 7 }],
    [{ relayId: ['x'], conversationId: 'conv-0' }],
    ['conv-0'],
    [{ relayId: RELAY_A, conversationId: 'x'.repeat(201) }],
    [{ relayId: ' ', conversationId: 'conv-0' }],
    'conv-0',
    { relayId: RELAY_A, conversationId: 'conv-0' },
  ];
  for (const lineage of malformed) assert.equal(peer(lineage).lineage, undefined, JSON.stringify(lineage).slice(0, 60));

  // Not bound by this relay: none is kept.
  assert.equal(normalizeRemoteRelayOrigin({ relayId: RELAY_A, conversationId: 'conv-0', verified: true, entryId: 'e', lineage: full }).lineage, undefined);
  assert.equal(normalizeRemoteRelayOrigin({ relayId: RELAY_A, conversationId: 'conv-0', verified: false, lineage: full }, { trusted: true }).lineage, undefined);
  assert.equal(normalizeRemoteRelayOrigin({ relayId: RELAY_A, conversationId: 'conv-0', lineage: full }, { trusted: true }).lineage, undefined);
});

test('a lineage never sets the origin\'s relay part', () => {
  const origin = normalizeRemoteRelayOrigin({
    conversationId: 'conv-0', verified: true, entryId: 'entry-relay-a', lineage: [{ relayId: RELAY_A, conversationId: 'conv-0' }],
  }, { trusted: true });
  assert.equal(origin, null, 'an origin with no relay is none, whatever its lineage');
  const named = normalizeRemoteRelayOrigin({
    relayName: 'relay A', conversationId: 'conv-0', verified: true, entryId: 'entry-relay-a', lineage: [{ relayId: RELAY_B, conversationId: 'conv-9' }],
  }, { trusted: true });
  assert.equal(named.relayId, '');
  assert.equal(named.relayName, 'relay A');
});

test('an origin no key or loopback bound keeps no lineage: an unknown creator stays unknown', () => {
  const db = database();
  const projects = withProjects(db, RELAY_B);
  // conv-impl on relay A implemented; conv-claim's origin is a claim nobody
  // bound, naming conv-impl and a lineage that leaves conv-impl out.
  implementedBy(projects, peerActor(RELAY_A, 'conv-impl'));
  addConversation(db, 'conv-claim');
  const claimed = { relayId: RELAY_A, conversationId: 'conv-impl', lineage: [{ relayId: RELAY_A, conversationId: 'conv-innocent' }] };
  const read = readRemoteRelayRequest({ headers: {}, body: { origin: claimed } }, { inboundEnabled: () => true, listRelays: () => [] });
  assert.equal(read.verified, false);
  assert.equal(read.origin.verified, false);
  assert.equal(read.origin.lineage, undefined);
  createRemoteRelayRepository(db).setConversationOrigin('conv-claim', read.origin);
  const stored = storedOrigin(db, 'conv-claim');
  assert.equal(stored.verified, false);
  assert.equal(stored.lineage, undefined);

  const verifier = createProjectVerifier({ db, selfRelayId: RELAY_B });
  assert.equal(verifier.verifierContext('conv-claim').lineageUnknown, true);
  assert.throws(() => verifyAs(projects, sessionActor(verifier, RELAY_B, 'conv-claim')), code(E.lineageUnknown));

  // Even a row that holds such a lineage beside verified: false stays unknown.
  addConversation(db, 'conv-written');
  db.prepare('UPDATE conversations SET origin_json = ? WHERE id = ?').run(JSON.stringify({ ...claimed, verified: false }), 'conv-written');
  assert.equal(verifier.verifierContext('conv-written').lineageUnknown, true);
  assert.throws(() => verifyAs(projects, sessionActor(verifier, RELAY_B, 'conv-written')), code(E.lineageUnknown));
  // And it gives the sessions it creates no lineage either.
  assert.equal(createSessionProjectRefs({ db, selfRelayId: RELAY_B }).creatorLineage('conv-written'), null);
});

test('an ordinary session and its compaction keep a known lineage', () => {
  const db = database();
  addConversation(db, 'conv-own');
  addConversation(db, 'conv-own-2', { from: 'conv-own' });
  const refs = createSessionProjectRefs({ db, selfRelayId: RELAY_B });
  assert.deepEqual(refs.creatorLineage('conv-own-2'), [{ relayId: RELAY_B, conversationId: 'conv-own' }]);
  assert.equal(refs.creatorLineage(''), null);
  assert.equal(createSessionProjectRefs({ db, selfRelayId: '' }).creatorLineage('conv-own'), null);
  assert.deepEqual(creatorLineageField(null, 'conv-own'), {});
});

// ─── The stored ref ──────────────────────────────────────────────────────────

test('a project and slice of this relay resolve to its instance id and their ids, and are stored, read, carried and cleared', () => {
  const db = database();
  const projects = withProjects(db, RELAY_B);
  addConversation(db, 'conv-s');
  const refs = createSessionProjectRefs({ db, selfRelayId: () => RELAY_B, now: () => NOW });
  assert.equal(refs.available(), true);
  const alpha = projectIdOf(projects, 'alpha');
  const s1 = projects.readProject('alpha').milestones[0].slices.find((slice) => slice.key === 's1').id;
  const ref = refs.resolve('alpha', 's1');
  assert.deepEqual(ref, { homeRelayId: RELAY_B, projectId: alpha, sliceId: s1 });
  assert.deepEqual(refs.resolve(alpha, null), { homeRelayId: RELAY_B, projectId: alpha, sliceId: null });

  assert.equal(refs.write('conv-s', ref), true);
  assert.deepEqual(JSON.parse(storedRef(db, 'conv-s')), { ...ref, setAt: AT });
  assert.deepEqual(refs.read('conv-s'), { ...ref, setAt: AT });
  assert.equal(refs.write('conv-none', ref), false);

  addConversation(db, 'conv-s-2', { from: 'conv-s' });
  assert.equal(refs.carryToCompacted('conv-s', 'conv-s-2'), true);
  assert.deepEqual(refs.read('conv-s-2'), { ...ref, setAt: AT });

  refs.write('conv-s', null);
  assert.equal(storedRef(db, 'conv-s'), null);
  assert.equal(refs.read('conv-s'), null);
});

test('a project that cannot take a session is refused with the project service\'s code', () => {
  const db = database();
  withProjects(db, RELAY_B);
  const refs = createSessionProjectRefs({ db, selfRelayId: RELAY_B });
  const cases = [
    [{ project: 'nope' }, E.notFound, 404],
    [{ project: 'gamma' }, E.draft],
    [{ project: 'delta' }, E.archived],
    [{ project: 'alpha', slice: 'b1' }, E.sliceNotFound],
    [{ slice: 's1' }, E.invalid],
    [{ project: 'alpha', slice: 5 }, E.invalid],
  ];
  for (const [body, expected, status] of cases) {
    const { refusal } = requestedProjectRef(refs, body, 'No session was created.');
    assert.equal(refusal.body.code, expected, JSON.stringify(body));
    assert.equal(refusal.body.ok, false);
    assert.match(refusal.body.error, /\. No session was created\.$/);
    if (status) assert.equal(refusal.status, status);
  }
  assert.deepEqual(requestedProjectRef(refs, {}, 'x'), { ref: null });
  assert.deepEqual(requestedProjectRef(refs, { project: '', slice: '' }, 'x'), { ref: null });
});

test('without the column, or before the relay knows its instance id, a project is unavailable', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, origin_json TEXT, compacted_from TEXT, compacted_into TEXT)');
  const refs = createSessionProjectRefs({ db, selfRelayId: RELAY_B });
  assert.equal(refs.available(), false);
  assert.equal(refs.read('conv-x'), null);
  assert.equal(refs.carryToCompacted('conv-x', 'conv-y'), false);
  const { refusal } = requestedProjectRef(refs, { project: 'alpha' }, 'No session was created.');
  assert.equal(refusal.status, 503);
  assert.equal(refusal.body.code, PROJECT_REF_UNAVAILABLE);
  assert.equal(requestedProjectRef(null, { project: 'alpha' }, '').refusal.body.code, PROJECT_REF_UNAVAILABLE);

  const noId = createSessionProjectRefs({ db: database(), selfRelayId: () => '' });
  assert.equal(requestedProjectRef(noId, { project: 'alpha' }, '').refusal.status, 503);
  assert.throws(() => createSessionProjectRefs({}), /needs db/);
});

test('readProjectRef keeps the known fields of a well-formed ref and nothing else', () => {
  const ref = { homeRelayId: RELAY_B, projectId: 'p-1', sliceId: 's-1', setAt: AT };
  assert.deepEqual(readProjectRef(JSON.stringify({ ...ref, extra: 1 })), ref);
  assert.deepEqual(readProjectRef({ ...ref, unverified: true }), { ...ref, unverified: true });
  assert.deepEqual(readProjectRef({ ...ref, unverified: 'yes' }), ref);
  assert.deepEqual(readProjectRef({ homeRelayId: RELAY_B, projectId: 'p-1' }), { homeRelayId: RELAY_B, projectId: 'p-1', sliceId: null, setAt: null });
  for (const bad of [null, '', '{', '[]', 7, { projectId: 'p-1' }, { homeRelayId: RELAY_B }, { homeRelayId: 'x'.repeat(201), projectId: 'p-1' }]) {
    assert.equal(readProjectRef(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(projectRefAnswer(JSON.stringify(ref)), { homeRelayId: RELAY_B, projectId: 'p-1', sliceId: 's-1' });
  assert.equal(projectRefAnswer(null), null);
});

test('list and read show a session\'s project by the relay\'s name', () => {
  const ref = JSON.stringify({ homeRelayId: RELAY_B, projectId: 'p-1', sliceId: null, setAt: AT });
  const self = { relayId: RELAY_B, name: 'relay B' };
  assert.deepEqual(projectRefField({ projectRef: ref }, { relay: self }), { project: { relay: 'relay B', projectId: 'p-1', sliceId: null } });
  assert.deepEqual(projectRefField({ projectRef: ref }, { relays: [{ relayId: RELAY_B, name: 'paired B' }] }).project.relay, 'paired B');
  assert.equal(projectRefField({ projectRef: ref }).project.relay, RELAY_B);
  const unverified = JSON.stringify({ homeRelayId: RELAY_B, projectId: 'p-1', unverified: true });
  assert.equal(projectRefField({ projectRef: unverified }, { relay: self }).project.unverified, true);
  assert.deepEqual(projectRefField({ projectRef: null }), {});
  assert.deepEqual(projectRefField({}), {});
  assert.deepEqual(projectRefField(null), {});

  assert.deepEqual(projectSettingField({ cwd: '/home/dev' }), {});
  assert.deepEqual(projectSettingField({ project: null }), { project: null });
  assert.deepEqual(projectSettingField({ project: { homeRelayId: RELAY_B, projectId: 'p-1', sliceId: 's-1' } }, self), { project: { relay: 'relay B', projectId: 'p-1', sliceId: 's-1' } });
});

test('create_session: the bootstrap gets project and slice; an older target leaves a warning', () => {
  assert.deepEqual(projectBootstrapFields({ project: 'alpha', slice: 's1', title: 'x' }), { project: 'alpha', slice: 's1' });
  assert.deepEqual(projectBootstrapFields({}), {});
  assert.deepEqual(projectCreateOutcome({}, {}), { fields: {}, warning: null, missing: '' });

  const self = { relayId: RELAY_B, name: 'relay B' };
  const answered = projectCreateOutcome({ project: 'alpha' }, { projectRef: { homeRelayId: RELAY_B, projectId: 'p-1', sliceId: null } }, { relay: self });
  assert.deepEqual(answered, { fields: { project: { relay: 'relay B', projectId: 'p-1', sliceId: null } }, warning: null, missing: '' });

  const older = projectCreateOutcome({ project: 'alpha', slice: 's1' }, { ok: true, conversationId: 'conv-new' }, { where: 'relay B' });
  assert.equal(older.fields.project, null);
  assert.match(older.fields.projectWarning, /WITHOUT its project "alpha" and slice "s1": relay B ignored them/);
  assert.equal(older.warning, older.fields.projectWarning);
  assert.equal(older.missing, 'no project: target too old');
});

test('update_session: project, slice, clearing and refusals', () => {
  const db = database();
  const projects = withProjects(db, RELAY_B);
  const refs = createSessionProjectRefs({ db, selfRelayId: RELAY_B });
  const alpha = projectIdOf(projects, 'alpha');
  const beta = projectIdOf(projects, 'beta');
  const sliceId = (key) => projects.readProject('alpha').milestones[0].slices.find((slice) => slice.key === key).id;
  const stored = (projectId, slice = null) => JSON.stringify({ homeRelayId: RELAY_B, projectId, sliceId: slice, setAt: AT });

  assert.deepEqual(planProjectRefUpdate(refs, { title: 'x' }, null), {});
  assert.deepEqual(planProjectRefUpdate(refs, { project: 'alpha' }, null), { ref: { homeRelayId: RELAY_B, projectId: alpha, sliceId: null }, changed: ['project'] });
  assert.deepEqual(planProjectRefUpdate(refs, { project: 'alpha', slice: 's1' }, null).changed, ['project', 'slice']);
  // The same project again keeps its slice; nothing changes.
  assert.deepEqual(planProjectRefUpdate(refs, { project: 'alpha' }, stored(alpha, sliceId('s1'))), {});
  // A slice alone works on the session's project.
  assert.deepEqual(planProjectRefUpdate(refs, { slice: 's2' }, stored(alpha, sliceId('s1'))), { ref: { homeRelayId: RELAY_B, projectId: alpha, sliceId: sliceId('s2') }, changed: ['slice'] });
  assert.deepEqual(planProjectRefUpdate(refs, { slice: null }, stored(alpha, sliceId('s1'))), { ref: { homeRelayId: RELAY_B, projectId: alpha, sliceId: null }, changed: ['slice'] });
  // Another project drops the old slice.
  assert.deepEqual(planProjectRefUpdate(refs, { project: 'beta' }, stored(alpha, sliceId('s1'))), { ref: { homeRelayId: RELAY_B, projectId: beta, sliceId: null }, changed: ['project', 'slice'] });
  // null clears; nothing to clear is no change.
  assert.deepEqual(planProjectRefUpdate(refs, { project: null }, stored(alpha, sliceId('s1'))), { ref: null, changed: ['project', 'slice'] });
  assert.deepEqual(planProjectRefUpdate(refs, { project: null }, stored(alpha)), { ref: null, changed: ['project'] });
  assert.deepEqual(planProjectRefUpdate(refs, { project: null }, null), {});

  const refused = (wanted, current = null) => planProjectRefUpdate(refs, wanted, current).refusal;
  assert.equal(refused({ slice: 's1' }).body.code, E.invalid);
  assert.match(refused({ slice: 's1' }).body.error, /this session has no project: name project with the slice\. Nothing was changed\.$/);
  assert.equal(refused({ project: 'gamma' }).body.code, E.draft);
  assert.equal(refused({ project: 'alpha', slice: 'b1' }).body.code, E.sliceNotFound);
  assert.equal(refused({ slice: 'b1' }, stored(alpha)).body.code, E.sliceNotFound);
  assert.equal(planProjectRefUpdate({ available: () => false }, { project: 'alpha' }, null).refusal.status, 503);
});

test('a refusal words its error with or without a tail', () => {
  const error = new ProjectError(E.notFound, 'no such project', { field: 'project' });
  assert.deepEqual(projectRefRefusal(error, ''), { status: 404, body: { ok: false, code: E.notFound, error: 'no such project.', details: { field: 'project' } } });
  assert.match(projectRefRefusal(error).body.error, /^no such project\. No conversation was created\.$/);
  assert.equal(projectRefRefusal(new Error('boom'), '').body.error.endsWith('(its storage is missing).'), true);
});

// ─── A session linked to a milestone ─────────────────────────────────────────

test('a milestone of this relay\'s project resolves to its id and is stored, read, shown and carried; never beside a slice', () => {
  const db = database();
  const projects = withProjects(db, RELAY_B);
  addConversation(db, 'conv-lead');
  const refs = createSessionProjectRefs({ db, selfRelayId: () => RELAY_B, now: () => NOW });
  const alpha = projectIdOf(projects, 'alpha');
  const view = projects.readProject('alpha');
  const m1 = view.milestones[0].id;
  assert.match(m1, /^mst_/);
  const ref = refs.resolve('alpha', null, 'm1');
  assert.deepEqual(ref, { homeRelayId: RELAY_B, projectId: alpha, sliceId: null, milestoneId: m1 });
  assert.deepEqual(refs.resolve(alpha, null, m1), ref, 'by id too');
  assert.deepEqual(milestonePart(view, 'm1'), { milestoneId: m1 });
  assert.deepEqual(milestonePart(view, ''), {});
  assert.equal(milestoneIn(view, m1.toUpperCase()), m1);
  assert.throws(() => refs.resolve('alpha', null, 'm9'), code(E.milestoneNotFound));
  assert.throws(() => milestoneIn(view, 'mst_none'), code(E.milestoneNotFound));
  // beta has a milestone m1 of its own: alpha's id is not one of beta's.
  assert.throws(() => milestoneIn(projects.readProject('beta'), m1), code(E.milestoneNotFound));

  assert.equal(refs.writeChecked('conv-lead', ref), true);
  assert.deepEqual(refs.read('conv-lead'), { ...ref, setAt: AT });
  assert.deepEqual(projectRefAnswer(storedRef(db, 'conv-lead')), ref);
  assert.deepEqual(projectRefField({ projectRef: storedRef(db, 'conv-lead') }, { relay: { relayId: RELAY_B, name: 'relay B' } }), {
    project: { relay: 'relay B', projectId: alpha, sliceId: null, milestoneId: m1 },
  });
  addConversation(db, 'conv-lead-2', { from: 'conv-lead' });
  refs.carryToCompacted('conv-lead', 'conv-lead-2');
  assert.equal(refs.read('conv-lead-2').milestoneId, m1);
  // A milestone that is not the project's is not stored.
  assert.throws(() => refs.writeChecked('conv-lead', { ...ref, milestoneId: 'mst_none' }), code(E.milestoneNotFound));
  assert.equal(refs.read('conv-lead').milestoneId, m1);

  // A stored ref with a slice has no milestone, whatever it says.
  assert.equal('milestoneId' in readProjectRef({ homeRelayId: RELAY_B, projectId: alpha, sliceId: 'slc_1', milestoneId: m1 }), false);
  assert.equal('milestoneId' in readProjectRef({ homeRelayId: RELAY_B, projectId: alpha }), false);
});

test('requestedProjectRef: a milestone needs its project, is text, and never comes with a slice', () => {
  const db = database();
  const projects = withProjects(db, RELAY_B);
  const refs = createSessionProjectRefs({ db, selfRelayId: RELAY_B });
  const m1 = projects.readProject('alpha').milestones[0].id;
  assert.equal(requestedProjectRef(refs, { project: 'alpha', milestone: 'm1' }).ref.milestoneId, m1);
  const refused = (body) => requestedProjectRef(refs, body).refusal.body;
  assert.match(refused({ milestone: 'm1' }).error, /a milestone needs its project/);
  assert.match(refused({ project: 'alpha', milestone: 7 }).error, /milestone must be text/);
  assert.match(refused({ project: 'alpha', slice: 's1', milestone: 'm1' }).error, /linked to a slice or to a milestone, not both/);
  assert.equal(refused({ project: 'alpha', milestone: 'm9' }).code, E.milestoneNotFound);
});

test('create_session: the bootstrap gets the milestone only when the call names it; a target that ignored it leaves a warning', () => {
  const linked = { homeRelayId: RELAY_B, projectId: 'p-1', sliceId: null };
  const ignored = projectCreateOutcome({ project: 'alpha', milestone: 'm1' }, { projectRef: linked }, { where: 'relay B' });
  assert.match(ignored.warning, /linked to project "alpha" WITHOUT its milestone "m1": relay B ignored it/);
  assert.equal(ignored.fields.projectWarning, ignored.warning);
  assert.equal(ignored.fields.project.projectId, 'p-1');
  assert.equal(projectCreateOutcome({ project: 'alpha', milestone: 'm1' }, { projectRef: { ...linked, milestoneId: 'mst_1' } }).warning, null);
  assert.deepEqual(projectBootstrapFields({ project: 'alpha', milestone: 'm1', title: 'x' }), { project: 'alpha', milestone: 'm1' });
  assert.deepEqual(projectBootstrapFields({ project: 'alpha' }), { project: 'alpha' });
});

test('update_session: a milestone alone works on the session\'s project; slice and milestone take each other\'s place', () => {
  const db = database();
  const projects = withProjects(db, RELAY_B);
  const refs = createSessionProjectRefs({ db, selfRelayId: RELAY_B });
  const alpha = projectIdOf(projects, 'alpha');
  const beta = projectIdOf(projects, 'beta');
  const view = projects.readProject('alpha');
  const m1 = view.milestones[0].id;
  const s1 = view.milestones[0].slices.find((slice) => slice.key === 's1').id;
  const stored = (projectId, extra = {}) => JSON.stringify({ homeRelayId: RELAY_B, projectId, sliceId: null, ...extra, setAt: AT });
  const lead = { homeRelayId: RELAY_B, projectId: alpha, sliceId: null, milestoneId: m1 };

  assert.deepEqual(planProjectRefUpdate(refs, { project: 'alpha', milestone: 'm1' }, null), { ref: lead, changed: ['project', 'milestone'] });
  assert.deepEqual(planProjectRefUpdate(refs, { milestone: 'm1' }, stored(alpha)), { ref: lead, changed: ['milestone'] });
  assert.deepEqual(planProjectRefUpdate(refs, { milestone: 'm1' }, stored(alpha, { sliceId: s1 })), { ref: lead, changed: ['slice', 'milestone'] });
  assert.deepEqual(planProjectRefUpdate(refs, { slice: 's1' }, stored(alpha, { milestoneId: m1 })), { ref: { homeRelayId: RELAY_B, projectId: alpha, sliceId: s1 }, changed: ['slice', 'milestone'] });
  // The same again, or the project named again: nothing changes, the milestone stays.
  assert.deepEqual(planProjectRefUpdate(refs, { milestone: 'm1' }, stored(alpha, { milestoneId: m1 })), {});
  assert.deepEqual(planProjectRefUpdate(refs, { project: 'alpha' }, stored(alpha, { milestoneId: m1 })), {});
  assert.deepEqual(planProjectRefUpdate(refs, { milestone: null }, stored(alpha, { milestoneId: m1 })), { ref: { homeRelayId: RELAY_B, projectId: alpha, sliceId: null }, changed: ['milestone'] });
  assert.deepEqual(planProjectRefUpdate(refs, { project: 'beta' }, stored(alpha, { milestoneId: m1 })), { ref: { homeRelayId: RELAY_B, projectId: beta, sliceId: null }, changed: ['project', 'milestone'] });
  assert.deepEqual(planProjectRefUpdate(refs, { project: null }, stored(alpha, { milestoneId: m1 })), { ref: null, changed: ['project', 'milestone'] });

  const refused = (wanted, current = null) => planProjectRefUpdate(refs, wanted, current).refusal;
  assert.match(refused({ milestone: 'm1' }).body.error, /this session has no project: name project with the milestone\. Nothing was changed\.$/);
  assert.equal(refused({ milestone: 'm9' }, stored(alpha)).body.code, E.milestoneNotFound);
  assert.match(refused({ milestone: 'm1' }, JSON.stringify({ homeRelayId: RELAY_A, projectId: 'prj_far', sliceId: null })).body.error, /lives on another relay: name project and project_relay with the milestone/);
});

test('a milestone asked of a home that was not reached is a failure, never a session linked to less', () => {
  const settled = { ref: { homeRelayId: RELAY_A, projectId: 'prj_far', sliceId: null, unverified: true } };
  const failed = milestoneSettled({ project: 'far', milestone: 'm1' }, settled);
  assert.equal(failed.failure.status, 502);
  assert.match(failed.failure.body.error, /could not be reached, and a milestone is checked there/);
  const reached = { ref: { ...settled.ref, milestoneId: 'mst_1' } };
  assert.equal(milestoneSettled({ project: 'far', milestone: 'm1' }, reached), reached);
  assert.equal(milestoneSettled({ project: 'far' }, settled), settled);
  const refusal = { failure: { status: 404 } };
  assert.equal(milestoneSettled({ project: 'far', milestone: 'm1' }, refusal), refusal);
});

test('an inherited link keeps its mark until settleInherited checks it: no call\'s answer and no move takes it off', () => {
  const db = database();
  addConversation(db, 'conv-new');
  const refs = createSessionProjectRefs({ db, selfRelayId: () => RELAY_B, now: () => NOW });
  const link = { homeRelayId: RELAY_A, projectId: 'prj_alpha01', sliceId: 'slc_one01' };
  const pending = { ...link, unverified: true, inherited: true };
  const stored = () => {
    const { setAt: _setAt, ...rest } = refs.read('conv-new');
    return rest;
  };
  refs.write('conv-new', pending);
  assert.deepEqual(stored(), pending);
  // The mark is read only on an unverified ref.
  assert.deepEqual(readProjectRef({ ...link, inherited: true }), { ...link, setAt: null });
  assert.deepEqual(readProjectRef({ ...pending, inherited: 'yes' }), { ...link, setAt: null, unverified: true });

  assert.equal(refs.markVerified('conv-new', { homeRelayId: RELAY_A, projectId: link.projectId, sliceIds: [link.sliceId] }), false);
  assert.deepEqual(stored(), pending);
  assert.equal(refs.repoint({ oldHome: RELAY_A, projectId: link.projectId, newHome: 'relay-c-instance', answered: true, sliceIds: [link.sliceId] }), 1);
  const moved = { ...link, homeRelayId: 'relay-c-instance' };
  assert.deepEqual(stored(), { ...moved, unverified: true, inherited: true });

  assert.equal(refs.settleInherited('conv-new', link, 'checked'), false, 'not the link the session carries');
  assert.equal(refs.settleInherited('conv-new', moved, 'unchecked'), false, 'unchecked already');
  assert.equal(refs.settleInherited('conv-new', moved, 'checked'), true);
  assert.deepEqual(stored(), moved);
  // 'unchecked' writes nothing, also on a link that is checked by now.
  assert.equal(refs.settleInherited('conv-new', moved, 'unchecked'), false);
  assert.deepEqual(stored(), moved);
  assert.equal(refs.settleInherited('conv-new', moved, 'checked'), false, 'checked already');

  // An archived session's pending link is listed with the others, and 'checked' takes its marks off.
  addConversation(db, 'conv-old');
  addConversation(db, 'conv-plain');
  refs.write('conv-old', pending);
  refs.write('conv-plain', { ...link, unverified: true });
  db.prepare("UPDATE conversations SET archived = 1 WHERE id = 'conv-old'").run();
  assert.deepEqual(refs.pendingInherited({ homeRelayId: RELAY_A, projectId: link.projectId }), ['conv-old']);
  assert.deepEqual(refs.pendingInherited({ homeRelayId: 'relay-c-instance', projectId: link.projectId }), []);
  assert.deepEqual(refs.pendingInherited({ homeRelayId: RELAY_A, projectId: 'prj_other01' }), []);
  assert.deepEqual(refs.pendingInherited(), []);
  assert.equal(refs.settleInherited('conv-plain', link, 'checked'), false, 'not an inherited link');
  assert.equal(refs.settleInherited('conv-old', link, 'checked'), true);
  const { setAt: _setAt, ...old } = refs.read('conv-old');
  assert.deepEqual(old, link);
  assert.equal(db.prepare("SELECT archived FROM conversations WHERE id = 'conv-old'").get().archived, 1);
  assert.deepEqual(refs.pendingInherited({ homeRelayId: RELAY_A, projectId: link.projectId }), []);

  // create_session's answer shows it unchecked, without the warning of a home that was not reached.
  const self = { relayId: RELAY_B, name: 'relay B' };
  const relays = [{ relayId: RELAY_A, name: 'relay A' }];
  const made = projectCreateOutcome({ project: link.projectId }, { projectRef: pending }, { relay: self, relays });
  assert.deepEqual(made, { fields: { project: { relay: 'relay A', projectId: link.projectId, sliceId: link.sliceId, unverified: true } }, warning: null, missing: '' });
  const named = projectCreateOutcome({ project: link.projectId }, { projectRef: { ...link, unverified: true } }, { relay: self, relays });
  assert.match(named.warning, /could not be reached/);
});

test('three relays: the line reaches the verifier, never a stored or served verification, slice or history entry', () => {
  // Relay C's conv-root made relay A's conv-maker, which made relay B's conv-child.
  const RELAY_C = 'relay-c-instance';
  const lineage = [{ relayId: RELAY_A, conversationId: 'conv-maker' }, { relayId: RELAY_C, conversationId: 'conv-root' }];
  const db = database();
  const projects = withProjects(db, RELAY_B);
  projects.addSlice(owner, 'alpha', { milestone: 'm1', key: 'ov', title: 'Owner checks', ownerVerifies: true });
  addConversation(db, 'conv-child');
  const bound = readRemoteRelayRequest(asPeer({ headers: {}, body: { origin: { relayId: RELAY_A, conversationId: 'conv-maker', hops: 1, lineage } } }, ENTRY_A), { inboundEnabled: () => true, listRelays: () => [] });
  createRemoteRelayRepository(db).setConversationOrigin('conv-child', bound.origin);
  const verifier = createProjectVerifier({ db, selfRelayId: RELAY_B });
  const child = sessionActor(verifier, RELAY_B, 'conv-child');
  assert.deepEqual(child.lineage.map((entry) => entry.conversationId), ['conv-child', 'conv-maker', 'conv-root']);

  // The self-verify guard still reads the whole line: conv-root implemented beta's b1.
  projects.setSliceState(peerActor(RELAY_C, 'conv-root'), 'beta', 'b1', { state: 'in_progress' });
  projects.setSliceState(peerActor(RELAY_C, 'conv-root'), 'beta', 'b1', { state: 'implemented' });
  assert.throws(() => projects.setSliceState(child, 'beta', 'b1', { state: 'verified', checkNote: 'ran the tests' }), code(E.sameSession));

  projects.setSliceState(peerActor(RELAY_A, 'conv-impl'), 'alpha', 'ov', { state: 'in_progress' });
  projects.setSliceState(peerActor(RELAY_A, 'conv-impl'), 'alpha', 'ov', { state: 'implemented', commit: 'c'.repeat(40) });
  const asked = projects.setSliceState(child, 'alpha', 'ov', { state: 'verified', checkNote: 'ran the tests', commit: 'c'.repeat(40) },
    { commitCheck: { result: 'ok', commit: 'c'.repeat(40), checkedAt: AT, relayId: RELAY_B, ref: 'refs/remotes/origin/main' } });
  assert.equal(asked.status, 'awaiting_owner');
  const stored = () => JSON.stringify(db.prepare('SELECT requested_by_json AS by FROM project_verifications').all());
  assert.equal(stored().includes('conv-root'), false, 'not stored');
  assert.equal(JSON.parse(db.prepare('SELECT requested_by_json AS by FROM project_verifications').get().by).conversationId, 'conv-child');

  // An older row that stored the line: every read drops it, and the decision does not carry it on.
  db.prepare('UPDATE project_verifications SET requested_by_json = ?').run(JSON.stringify({ kind: 'agent', relayId: RELAY_B, conversationId: 'conv-child', lineage: child.lineage }));
  const served = (when) => {
    const reads = { pending: projects.pendingVerifications('alpha'), inbox: projects.inboxVerifications(), project: projects.readProject('alpha'), history: projects.readHistory('alpha') };
    for (const [read, value] of Object.entries(reads)) assert.equal(JSON.stringify(value).includes('conv-root'), false, `${when}: ${read}`);
  };
  served('while it waits');
  assert.equal(projects.pendingVerifications('alpha').verifications[0].requestedBy.conversationId, 'conv-child');
  projects.decideVerification(owner, 'alpha', asked.verificationId, { decision: 'verify' });
  assert.equal(JSON.stringify(db.prepare("SELECT s.verified_json, (SELECT group_concat(h.after_json) FROM project_history h WHERE h.slice_id = s.id) AS h FROM project_slices s WHERE s.key = 'ov'").get()).includes('conv-root'), false, 'not stored on the slice or its history');
  assert.equal(JSON.parse(db.prepare("SELECT verified_json FROM project_slices WHERE key = 'ov'").get().verified_json).proposedBy.conversationId, 'conv-child');

  // A slice and history row stored before: read without the line.
  const slice = db.prepare("SELECT id, verified_json FROM project_slices WHERE key = 'ov'").get();
  const old = JSON.parse(slice.verified_json);
  db.prepare('UPDATE project_slices SET verified_json = ? WHERE id = ?').run(JSON.stringify({ ...old, proposedBy: { ...old.proposedBy, lineage: child.lineage } }), slice.id);
  db.prepare('UPDATE project_history SET after_json = ? WHERE seq = (SELECT MAX(seq) FROM project_history)').run(JSON.stringify({ state: 'verified', verified: { proposedBy: { conversationId: 'conv-child', lineage: child.lineage } } }));
  served('old rows');
  assert.equal(projects.readProject('alpha').milestones[0].slices.find((s) => s.key === 'ov').verified.proposedBy.conversationId, 'conv-child');
});

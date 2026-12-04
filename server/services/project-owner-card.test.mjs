import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { PROJECT_VERIFICATION_NOTE_CHARS, RELAY_EVENT_PROJECT_VERIFICATION_TYPE } from '../../shared/relay-events.mjs';
import { createRelayEventService } from './relay-event-service.mjs';
import { createProjectParts } from './project-tool.mjs';
import { OWNER_VERIFY_KIND, PROJECT_ALREADY_DECIDED, ownerVerifyItem } from './project-owner-card.mjs';
import { INBOX_REMOTE_CHANGED_EVENT, PROJECTS_CHANGED_EVENT } from '../../shared/relay-asks.mjs';

const SELF = 'relay-a-instance';
const OTHER_RELAY = 'relay-b-instance';

const owner = { kind: 'person' };
const agent = (conversationId) => ({
  kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights: [],
  lineage: [{ relayId: SELF, conversationId }],
});
const peer = (conversationId) => ({
  kind: 'peer', relayId: OTHER_RELAY, conversationId, relayName: 'relay B', rights: [],
  lineage: [{ relayId: OTHER_RELAY, conversationId }],
});

// `repo`: the project has one, so implemented and verified carry a commit.
const REPO = { url: 'https://example.com/fixture-alpha.git', branch: 'main' };
const COMMIT = 'd'.repeat(40);
function setup({ emit = null, events = null, repo = false } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const emitted = [];
  const told = [];
  const relayEvents = events ? events(db) : { recordProjectVerification: (entry) => { told.push(entry); return 'conv-told'; } };
  const parts = createProjectParts({
    db,
    selfRelayId: SELF,
    relayEvents,
    // Every argument, so an event that grows a payload shows.
    emit: emit || ((...args) => emitted.push(args)),
    logger: { warn() {} },
  });
  const service = parts.service();
  service.createProject(owner, { key: 'alpha', name: 'Alpha', ...(repo ? { repo: REPO } : {}) });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One', ownerVerifies: true });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented', ...(repo ? { commit: COMMIT } : {}) });
  emitted.length = 0;
  const card = parts.ownerCard({
    sessionOf: (id) => ({ id, title: `Session ${id}`, startedBy: 'agent', group: null }),
    relayName: () => 'relay A',
  });
  return { db, parts, service, card, emitted, told };
}

const ask = (service, actor = agent('conv-check'), note = 'ran the tests') =>
  service.setSliceState(actor, 'alpha', 's1', { state: 'verified', checkNote: note });
const sliceRow = (db, key = 's1') => db.prepare('SELECT * FROM project_slices WHERE key = ?').get(key);
const projectId = (service) => service.readProject('alpha').project.id;

test('an agent verify on an "owner verifies" slice is one Inbox item; Verify sets verified by the person, proposed by the session', () => {
  const { db, service, card } = setup();
  assert.deepEqual(card.items(), []);
  const asked = ask(service);
  const items = card.items();
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.kind, OWNER_VERIFY_KIND);
  assert.equal(item.id, asked.verificationId);
  assert.equal(item.status, 'pending');
  assert.equal(item.projectName, 'Alpha');
  assert.equal(item.sliceKey, 's1');
  assert.equal(item.sliceTitle, 'One');
  assert.equal(item.version, sliceRow(db).version);
  assert.equal(item.evidence.note, 'ran the tests');
  assert.deepEqual(item.session, { id: 'conv-check', title: 'Session conv-check', startedBy: 'agent', group: null });
  assert.equal(item.requestedBy.conversationId, 'conv-check');

  const out = card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'verify', version: item.version });
  assert.equal(out.status, 200);
  assert.equal(out.body.state, 'verified');
  assert.equal(out.body.requestedBy, undefined);
  const stored = JSON.parse(sliceRow(db).verified_json);
  assert.equal(stored.by.kind, 'person');
  assert.equal(stored.by.relayId, SELF);
  assert.equal(stored.proposedBy.conversationId, 'conv-check');
  assert.deepEqual(card.items(), []);
});

test('Reject needs a note and sends the slice back to in_progress', () => {
  const { db, service, card } = setup();
  ask(service);
  const [item] = card.items();
  const bare = card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'reject', note: '  ', version: item.version });
  assert.equal(bare.status, 400);
  assert.equal(bare.body.code, 'PROJECT_NOTE_REQUIRED');
  assert.equal(sliceRow(db).state, 'implemented');
  assert.equal(card.items().length, 1);
  const out = card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'reject', note: 'the docs are missing', version: item.version });
  assert.equal(out.status, 200);
  assert.equal(sliceRow(db).state, 'in_progress');
  assert.deepEqual(card.items(), []);
});

test('a slice dropped or moved off implemented: the answer is already decided, nothing changes, the item is gone', () => {
  for (const move of ['dropped', 'in_progress']) {
    const { db, service, card } = setup();
    ask(service);
    const [item] = card.items();
    service.setSliceState(owner, 'alpha', 's1', { state: move, note: 'changed course' });
    assert.deepEqual(card.items(), [], move);
    const before = sliceRow(db);
    const out = card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'verify', version: item.version });
    assert.equal(out.status, 409, move);
    assert.equal(out.body.code, PROJECT_ALREADY_DECIDED);
    assert.equal(out.body.alreadyDecided, true);
    assert.equal(out.body.verification, 'withdrawn');
    assert.deepEqual(sliceRow(db), before, move);
  }
});

test('a second agent verify while one waits is 409 PROJECT_AWAITING_OWNER', () => {
  const { service, card } = setup();
  const asked = ask(service);
  assert.throws(() => ask(service, agent('conv-other')), (error) => {
    assert.equal(error.code, 'PROJECT_AWAITING_OWNER');
    assert.equal(error.status, 409);
    assert.equal(error.details.verificationId, asked.verificationId);
    return true;
  });
  assert.equal(card.items().length, 1);
});

test('the answer sends the slice version the card shows: a slice changed since is PROJECT_CONFLICT, the reloaded card answers', () => {
  const { db, service, card } = setup();
  ask(service);
  const [shown] = card.items();
  // An edit of its notes keeps the verification and moves the version.
  service.editSlice(owner, 'alpha', 's1', { notes: 'more detail' });
  const stale = card.answer({ projectId: shown.projectId, verificationId: shown.id, decision: 'verify', version: shown.version });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'PROJECT_CONFLICT');
  assert.equal(sliceRow(db).state, 'implemented');
  const [reloaded] = card.items();
  assert.equal(reloaded.version, shown.version + 1);
  assert.equal(card.answer({ projectId: reloaded.projectId, verificationId: reloaded.id, decision: 'verify', version: reloaded.version }).status, 200);
  // No version: refused before anything is read.
  const { service: other, card: otherCard } = setup();
  ask(other);
  const [item] = otherCard.items();
  assert.equal(otherCard.answer({ projectId: item.projectId, verificationId: item.id, decision: 'verify' }).status, 400);
  assert.equal(otherCard.items().length, 1);
});

test('the session that asked is told the decision when it is on this relay; an agent of another relay is not', () => {
  const { service, card, told } = setup();
  ask(service);
  const [item] = card.items();
  card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'reject', note: 'needs the docs', version: item.version });
  assert.equal(told.length, 1);
  assert.equal(told[0].conversationId, 'conv-check');
  assert.equal(told[0].verificationId, item.id);
  assert.deepEqual(told[0].relay, { id: SELF, name: 'relay A' });
  assert.equal(told[0].detail.decision, 'reject');
  assert.equal(told[0].detail.state, 'in_progress');
  assert.equal(told[0].detail.ownerNote, 'needs the docs');
  assert.equal(told[0].detail.sliceKey, 's1');
  assert.equal(told[0].detail.projectKey, 'alpha');
  // The agent's own note never goes back.
  assert.equal(JSON.stringify(told[0]).includes('ran the tests'), false);

  const far = setup();
  far.service.setSliceState(peer('conv-far'), 'alpha', 's1', { state: 'verified', checkNote: 'checked there' });
  const [farItem] = far.card.items();
  assert.deepEqual(farItem.session, { id: '', title: 'relay B', startedBy: 'agent', group: null });
  assert.equal(far.card.answer({ projectId: farItem.projectId, verificationId: farItem.id, decision: 'verify', version: farItem.version }).status, 200);
  assert.deepEqual(far.told, []);
});

test('the stored event row holds the owner\'s note clipped as the line shows it', () => {
  const at = '2026-12-01T10:00:00.000Z';
  const fx = setup({
    events: (db) => {
      db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run('conv-check', 'Run the tests', at, at);
      const service = createRelayEventService({
        db,
        stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
        relayName: () => 'relay A',
        now: () => Date.parse(at),
        setTimer: () => null,
        clearTimer: () => {},
        logger: { log() {}, warn() {} },
      });
      service.start();
      return service;
    },
  });
  ask(fx.service);
  const [item] = fx.card.items();
  const note = `the docs are missing ${'n'.repeat(500)}`;
  assert.equal(fx.card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'reject', note, version: item.version }).status, 200);
  const rows = fx.db.prepare('SELECT watcher_conversation_id, payload_json FROM relay_events WHERE type = ?').all(RELAY_EVENT_PROJECT_VERIFICATION_TYPE);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].watcher_conversation_id, 'conv-check');
  assert.equal(JSON.parse(rows[0].payload_json).detail.ownerNote, note.slice(0, PROJECT_VERIFICATION_NOTE_CHARS));
});

test('a paired relay\'s copy says what it is about, never the evidence, the ids that answer it or the session', () => {
  const { service, card } = setup({ repo: true });
  const check = { result: 'pending', reason: 'ref_missing', ref: 'refs/remotes/origin/fixture-ref', remote: 'fixture-remote', commit: COMMIT, relayId: SELF, checkedAt: '2026-12-01T09:59:00.000Z' };
  service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ran the tests', commit: COMMIT }, { commitCheck: check });
  const [here] = card.items();
  assert.deepEqual(here.evidence.check, { result: 'pending', reason: 'ref_missing', ref: check.ref }, 'the evidence is there to leave out');
  const [remote] = card.items({ forRemote: true });
  // Only these keys, so a new field reaches a paired relay only on purpose.
  assert.deepEqual(Object.keys(remote).sort(), ['createdAt', 'id', 'kind', 'projectKey', 'projectName', 'question', 'requestedBy', 'session', 'sliceKey', 'sliceTitle', 'status']);
  assert.equal(remote.kind, OWNER_VERIFY_KIND);
  assert.equal(remote.status, 'pending');
  assert.equal(remote.question, 'Verify s1 · One');
  assert.deepEqual(remote.session, { id: '', title: null, startedBy: 'agent', group: null });
  assert.deepEqual(remote.requestedBy, { relayName: 'relay A' });
  for (const field of ['evidence', 'projectId', 'sliceId', 'version']) assert.equal(field in remote, false, field);
  const copy = JSON.stringify(remote);
  for (const text of ['ran the tests', 'conv-check', COMMIT, 'ref_missing', check.ref, check.remote, REPO.url]) assert.equal(copy.includes(text), false, text);
});

test('the evidence is clipped to the service limits', () => {
  const item = ownerVerifyItem({
    verificationId: 'vrf_1', sliceKey: 'k'.repeat(90), sliceTitle: 't'.repeat(500), projectName: 'n'.repeat(500), sliceVersion: 3,
    evidence: { note: 'x'.repeat(5_000), commit: 'c'.repeat(500), check: { result: 'r'.repeat(500), reason: 'why'.repeat(200), evidence: 'peer text' } },
  }, { session: { id: '' } });
  assert.equal(item.evidence.note.length, 4_000);
  assert.equal(item.evidence.commit.length, 200);
  assert.equal(item.evidence.check.result.length, 200);
  assert.equal(item.evidence.check.reason.length, 200);
  assert.equal(item.evidence.check.evidence, undefined);
  assert.equal(item.sliceKey.length, 40);
  assert.equal(item.sliceTitle.length, 200);
  assert.equal(item.projectName.length, 120);
});

test('an archived project\'s verifications leave the Inbox and come back with it', () => {
  const { service, card } = setup();
  ask(service);
  service.updateProject(owner, 'alpha', { archived: true });
  assert.deepEqual(card.items(), []);
  service.updateProject(owner, 'alpha', { archived: false });
  assert.equal(card.items().length, 1);
});

test('live list: create, withdraw, decide, archive and delete each tell the browsers once; other writes not at all', () => {
  const fx = setup();
  // The Inbox's event only: every change of a project also sends projects_changed.
  const inboxEvents = (emitted) => emitted.filter(([event]) => event === INBOX_REMOTE_CHANGED_EVENT).length;
  const count = () => inboxEvents(fx.emitted);

  ask(fx.service);
  assert.equal(count(), 1, 'create');
  fx.service.editSlice(owner, 'alpha', 's1', { notes: 'more detail' });
  fx.service.editSlice(owner, 'alpha', 's2', { title: 'Two, again' });
  fx.service.setSliceState(owner, 'alpha', 's2', { state: 'ready' });
  assert.throws(() => ask(fx.service, agent('conv-other')));
  assert.equal(count(), 1, 'writes that touch no verification');

  fx.service.setSliceState(owner, 'alpha', 's1', { state: 'dropped', note: 'not needed' });
  assert.equal(count(), 2, 'withdraw');

  fx.service.setSliceState(owner, 'alpha', 's1', { state: 'planned' });
  fx.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'in_progress' });
  fx.service.setSliceState(agent('conv-impl'), 'alpha', 's1', { state: 'implemented' });
  assert.equal(count(), 2, 'no verification yet');
  ask(fx.service);
  assert.equal(count(), 3, 'create again');
  const [item] = fx.card.items();
  fx.card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'verify', version: item.version });
  assert.equal(count(), 4, 'decide');
  // Already decided: nothing moved.
  fx.card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'verify', version: item.version });
  assert.equal(count(), 4, 'already decided');

  const archive = setup();
  const archived = () => inboxEvents(archive.emitted);
  archive.service.updateProject(owner, 'alpha', { archived: true });
  assert.equal(archived(), 0, 'archive with nothing waiting');
  archive.service.updateProject(owner, 'alpha', { archived: false });
  ask(archive.service);
  archive.service.updateProject(owner, 'alpha', { archived: true });
  assert.equal(archived(), 2, 'archive');
  archive.service.updateProject(owner, 'alpha', { archived: false });
  assert.equal(archived(), 3, 'unarchive');
  archive.service.deleteProject(owner, 'alpha', { confirm: true });
  assert.equal(archived(), 4, 'delete');

  const empty = setup();
  empty.service.deleteProject(owner, 'alpha', { confirm: true });
  assert.equal(inboxEvents(empty.emitted), 0, 'delete with nothing waiting');
});

test('one owner decision tells the browsers once of each: the Inbox and the projects', () => {
  for (const [decision, note] of [['verify', ''], ['reject', 'the docs are missing']]) {
    const fx = setup();
    ask(fx.service);
    const [item] = fx.card.items();
    fx.emitted.length = 0;
    const out = fx.card.answer({ projectId: item.projectId, verificationId: item.id, decision, note, version: item.version });
    assert.equal(out.status, 200, decision);
    const byName = (a, b) => String(a[0]).localeCompare(String(b[0]));
    assert.deepEqual([...fx.emitted].sort(byName), [[INBOX_REMOTE_CHANGED_EVENT], [PROJECTS_CHANGED_EVENT, { projectId: item.projectId }]].sort(byName), decision);
  }
});

test('a browser push that throws leaves the write applied', () => {
  const fx = setup({ emit: () => { throw new Error('socket gone'); } });
  const asked = ask(fx.service);
  assert.match(asked.verificationId, /^vrf_/);
  const [item] = fx.card.items();
  assert.equal(item.id, asked.verificationId);
  const out = fx.card.answer({ projectId: item.projectId, verificationId: item.id, decision: 'verify', version: item.version });
  assert.equal(out.status, 200);
  assert.equal(sliceRow(fx.db).state, 'verified');
  assert.equal(projectId(fx.service), item.projectId);
});

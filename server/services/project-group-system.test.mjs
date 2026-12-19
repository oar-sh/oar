import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { PROJECT_CHANGED_ACTORS } from '../../shared/relay-events.mjs';
import { actorClass } from './project-changed-events.mjs';
import { pageHistoryRow } from './project-page.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { createProjectParts } from './project-tool.mjs';
import {
  GROUP_SYSTEM_REASONS,
  createGroupDeleteHook,
  detachDeletedGroupLocally,
  historyWho,
} from './project-group-system.mjs';

const SELF = 'relay-a-instance';
const OTHER = 'relay-b-instance';
const owner = { kind: 'person' };

function setup({ onChange = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { now: Date.parse('2026-12-18T10:00:00Z') };
  let n = 0;
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => clock.now,
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
    onChange,
  });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.createProject(owner, { key: 'beta', name: 'Beta' });
  return { db, service, clock, alpha: service.readProject('alpha').project.id, beta: service.readProject('beta').project.id };
}

const groupRows = (db, projectId) => db.prepare(`SELECT relay_id, group_id FROM project_groups WHERE project_id = ? ORDER BY relay_id, group_id`).all(projectId);
const lastHistory = (service, ref) => service.readHistory(ref, { limit: 1 }).entries.at(-1);
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

test('detachGroupBySystem removes the attach and writes the history as the group relay, with the reason', () => {
  const changes = [];
  const { db, service, alpha } = setup({ onChange: (change) => changes.push(change) });
  service.attachGroup(owner, 'alpha', { groupId: 'grp_local' });
  service.attachGroup(owner, 'alpha', { relayId: OTHER, groupId: 'grp_remote' });
  changes.length = 0;

  const local = service.detachGroupBySystem(alpha, { relayId: SELF, groupId: 'grp_local', reason: 'group_deleted' });
  assert.equal(local.ok, true);
  assert.ok(Number.isInteger(local.historySeq));
  assert.deepEqual(groupRows(db, alpha), [{ relay_id: OTHER, group_id: 'grp_remote' }]);
  const entry = lastHistory(service, 'alpha');
  assert.equal(entry.action, 'group.detach');
  assert.deepEqual(entry.before, { relayId: SELF, groupId: 'grp_local' });
  assert.deepEqual(entry.actor, { kind: 'relay', relayId: SELF, conversationId: null, calledAs: null, relayName: '', reason: 'group_deleted' });
  assert.deepEqual(changes.map((change) => change.historySeq), [local.historySeq], 'told once, after the commit');

  const remote = service.detachGroupBySystem(alpha, { relayId: OTHER, groupId: 'grp_remote', reason: 'group_missing', relayName: 'relay B' });
  assert.deepEqual(groupRows(db, alpha), []);
  assert.deepEqual(lastHistory(service, 'alpha').actor, { kind: 'relay', relayId: OTHER, conversationId: null, calledAs: null, relayName: 'relay B', reason: 'group_missing' });
  assert.ok(remote.historySeq > local.historySeq);
});

test('without an attach row nothing changes and no history is written; an unknown project is unchanged too', () => {
  const { service, alpha } = setup();
  const before = lastHistory(service, 'alpha').seq;
  assert.deepEqual(service.detachGroupBySystem(alpha, { relayId: SELF, groupId: 'grp_none', reason: 'group_deleted' }), { ok: true, unchanged: true });
  assert.equal(lastHistory(service, 'alpha').seq, before);
  assert.deepEqual(service.detachGroupBySystem('prj_gone', { relayId: SELF, groupId: 'grp_none', reason: 'group_deleted' }), { ok: true, unchanged: true, projectMissing: true });
  assert.throws(() => service.detachGroupBySystem(alpha, { relayId: SELF, groupId: 'grp_x', reason: 'owner' }), /unknown reason/);
  assert.throws(() => service.detachGroupBySystem(alpha, { relayId: '', groupId: 'grp_x', reason: 'group_deleted' }), /required/);
  assert.deepEqual(GROUP_SYSTEM_REASONS, ['group_deleted', 'group_missing']);
});

test('no route or tool can write as a relay: normalizeActor refuses the kind', () => {
  const { service } = setup();
  for (const actor of [{ kind: 'relay', relayId: OTHER, reason: 'group_deleted' }, { kind: 'relay' }]) {
    assert.throws(() => service.attachGroup(actor, 'alpha', { groupId: 'grp_x' }), code(PROJECT_ERRORS.invalid));
    assert.throws(() => service.detachGroup(actor, 'alpha', { groupId: 'grp_x' }), code(PROJECT_ERRORS.invalid));
  }
});

test('the record reads as the relay class, and a stale write names "<relay> (group deleted)" or "(group missing)"', () => {
  const { service, alpha } = setup();
  assert.equal(PROJECT_CHANGED_ACTORS[3], 'relay');
  service.attachGroup(owner, 'alpha', { relayId: OTHER, groupId: 'grp_remote' });
  service.attachGroup(owner, 'alpha', { groupId: 'grp_local' });
  const stale = service.readProject('alpha').project.version;
  service.updateProject(owner, 'alpha', { name: 'Alpha 2' }, { version: stale });
  service.detachGroupBySystem(alpha, { relayId: OTHER, groupId: 'grp_remote', reason: 'group_missing', relayName: 'relay B' });
  const entry = lastHistory(service, 'alpha');
  assert.equal(actorClass(entry.actor, SELF), 'relay');
  assert.equal(pageHistoryRow(entry, SELF).who, 'relay');
  assert.throws(() => service.updateProject(owner, 'alpha', { name: 'Alpha 3' }, { version: stale }), (error) => {
    assert.ok(code(PROJECT_ERRORS.conflict)(error));
    assert.match(error.message, /changed by relay "relay B" \(group missing\)/);
    return true;
  });
  service.detachGroupBySystem(alpha, { relayId: SELF, groupId: 'grp_local', reason: 'group_deleted' });
  assert.throws(() => service.updateProject(owner, 'alpha', { name: 'Alpha 3' }, { version: stale }), /changed by this relay \(group deleted\)/);
});

test('historyWho keeps the person and session texts', () => {
  assert.equal(historyWho(null), 'someone');
  assert.equal(historyWho({ kind: 'person' }), 'the owner');
  assert.equal(historyWho({ kind: 'person', via: OTHER, relayName: 'relay B' }), 'the owner from relay "relay B"');
  assert.equal(historyWho({ kind: 'person', via: OTHER }), 'the owner from a paired relay');
  assert.equal(historyWho({ kind: 'agent', conversationId: 'conv-1', relayName: 'relay A' }), 'session conv-1 on relay "relay A"');
  assert.equal(historyWho({ kind: 'agent' }), 'session ?');
  assert.equal(historyWho({ kind: 'relay', relayId: OTHER, reason: 'group_deleted' }, SELF), `relay ${OTHER} (group deleted)`);
  assert.equal(historyWho({ kind: 'relay', relayId: SELF, reason: 'group_missing' }, SELF), 'this relay (group missing)');
});

test('a group deleted on this relay leaves every project it was attached to; the boot deletes wait for the service', () => {
  const { db, service, alpha, beta } = setup();
  service.attachGroup(owner, 'alpha', { groupId: 'grp_shared' });
  service.attachGroup(owner, 'beta', { groupId: 'grp_shared' });
  service.attachGroup(owner, 'beta', { relayId: OTHER, groupId: 'grp_shared' });

  // The group repository on the same database, built before the service is ready.
  const logged = [];
  const hook = createGroupDeleteHook({ log: (line) => logged.push(line) });
  const groups = createConversationGroupRepository(db, { onGroupDeleted: hook.onGroupDeleted });
  db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES ('grp_shared', 'Shared', NULL, 'x', 'x')`).run();
  // The boot repair removes the empty group before the service is up.
  assert.deepEqual(groups.repair(), { headsDetached: 0, groupsRemoved: 1 });
  assert.deepEqual(hook.pending(), ['grp_shared']);
  assert.equal(groupRows(db, alpha).length, 1, 'nothing detached yet');

  hook.ready((groupId) => detachDeletedGroupLocally(service, groupId, { log: (line) => logged.push(line) }));
  assert.deepEqual(hook.pending(), []);
  assert.deepEqual(groupRows(db, alpha), []);
  // Only this relay's group of that id: relay B's group of the same id stays.
  assert.deepEqual(groupRows(db, beta), [{ relay_id: OTHER, group_id: 'grp_shared' }]);
  assert.equal(lastHistory(service, 'beta').actor.reason, 'group_deleted');
  assert.equal(lastHistory(service, 'beta').actor.relayId, SELF);

  // Later deletes go at once; a handler that fails is logged and never thrown.
  db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES ('grp_two', 'Two', NULL, 'x', 'x')`).run();
  service.attachGroup(owner, 'alpha', { groupId: 'grp_two' });
  assert.equal(groups.sweepEmpty(), 1);
  assert.deepEqual(groupRows(db, alpha), []);
  const failing = createGroupDeleteHook({ log: (line) => logged.push(line) });
  failing.ready(() => { throw new Error('service down'); });
  failing.onGroupDeleted('grp_three');
  assert.deepEqual(logged, ['[projects] group delete hook: service down']);
});

test('createProjectParts takes the hook as groupDeletes: the deletes kept before it, then each one, leave the projects', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const hook = createGroupDeleteHook({ log: () => {} });
  const groups = createConversationGroupRepository(db, { onGroupDeleted: hook.onGroupDeleted });
  const early = createProjectService({ db, selfRelayId: SELF });
  early.createProject(owner, { key: 'alpha', name: 'Alpha' });
  early.attachGroup(owner, 'alpha', { groupId: 'grp_early' });
  early.attachGroup(owner, 'alpha', { groupId: 'grp_late' });
  const alpha = early.readProject('alpha').project.id;
  db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES ('grp_early', 'Early', NULL, 'x', 'x')`).run();
  assert.equal(groups.sweepEmpty(), 1);
  assert.deepEqual(hook.pending(), ['grp_early']);

  createProjectParts({ db, selfRelayId: () => SELF, logger: { log() {}, warn() {} }, groupDeletes: hook });
  assert.deepEqual(hook.pending(), []);
  assert.deepEqual(groupRows(db, alpha), [{ relay_id: SELF, group_id: 'grp_late' }]);
  db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES ('grp_late', 'Late', NULL, 'x', 'x')`).run();
  assert.equal(groups.sweepEmpty(), 1);
  assert.deepEqual(groupRows(db, alpha), []);
});

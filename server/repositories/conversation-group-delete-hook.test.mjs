import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createConversationGroupRepository } from './conversation-group-repository.mjs';

// onGroupDeleted: every path that removes a group row tells it once, after
// the call returned; nothing else tells it, and a hook that fails is logged.

const NOW = '2026-12-18T10:00:00.000Z';

function setup({ hook } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const insert = db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`);
  const conv = (id, title = id) => insert.run(id, title, NOW, NOW);
  const told = [];
  const logged = [];
  const repo = createConversationGroupRepository(db, {
    onGroupDeleted: hook || ((groupId) => {
      // Told after the delete: the row is already gone.
      told.push({ groupId, present: !!db.prepare(`SELECT 1 FROM conversation_groups WHERE id = ?`).get(groupId) });
    }),
    log: (line) => logged.push(line),
  });
  return { db, repo, conv, told, logged };
}

const ids = (told) => told.map((entry) => entry.groupId);

test('the last member leaving tells once, after the row is gone; leaving a group with members left tells nothing', () => {
  const { repo, conv, told } = setup();
  conv('conv-a');
  conv('conv-b');
  const group = repo.createGroup({ name: 'Batch', conversationIds: ['conv-a', 'conv-b'] }, NOW);
  repo.setMembership('conv-a', null, NOW);
  assert.deepEqual(told, []);
  repo.setMembership('conv-b', null, NOW);
  assert.deepEqual(told, [{ groupId: group.id, present: false }]);
  // A move between groups that empties the source.
  const first = repo.createGroup({ name: 'First', conversationIds: ['conv-a'] }, NOW);
  const second = repo.createGroup({ name: 'Second', conversationIds: ['conv-b'] }, NOW);
  repo.moveConversation('conv-a', { groupId: second.id }, NOW);
  assert.deepEqual(ids(told), [group.id, first.id]);
  // A new group taking the last member of another.
  const third = repo.createGroup({ name: 'Third', conversationIds: ['conv-a', 'conv-b'] }, NOW);
  assert.deepEqual(ids(told), [group.id, first.id, second.id]);
  assert.ok(repo.getGroup(third.id));
});

test('a conversation delete, a dissolve, the create rollback, the sweep and the boot repair each tell once', () => {
  const { db, repo, conv, told } = setup();
  conv('conv-lead');
  conv('conv-child');
  const headed = repo.attachCreatedConversation('conv-child', 'conv-lead', NOW);
  repo.forgetConversation('conv-child', NOW);
  assert.deepEqual(told, []);
  repo.forgetConversation('conv-lead', NOW);
  assert.deepEqual(ids(told), [headed]);

  conv('conv-d');
  const dissolved = repo.createGroup({ name: 'Dissolve me', conversationIds: ['conv-d'] }, NOW);
  assert.equal(repo.dissolveGroup(dissolved.id), true);
  assert.equal(repo.dissolveGroup(dissolved.id), false);
  assert.deepEqual(ids(told), [headed, dissolved.id]);

  // The create route's rollback: a group created without members goes again.
  const rolledBack = repo.createGroup({ name: 'Nobody joined' }, NOW);
  assert.equal(repo.deleteIfEmpty(rolledBack.id), true);
  assert.equal(repo.deleteIfEmpty(rolledBack.id), false);
  assert.deepEqual(ids(told), [headed, dissolved.id, rolledBack.id]);

  conv('conv-s');
  conv('conv-r');
  const swept = repo.createGroup({ name: 'Swept', conversationIds: ['conv-s'] }, NOW);
  const repaired = repo.createGroup({ name: 'Repaired', conversationIds: ['conv-r'] }, NOW);
  db.prepare(`UPDATE conversations SET status = 'deleted' WHERE id = 'conv-s'`).run();
  assert.equal(repo.sweepEmpty(), 1);
  assert.deepEqual(ids(told).slice(3), [swept.id]);
  db.prepare(`DELETE FROM conversations WHERE id = 'conv-r'`).run();
  assert.deepEqual(repo.repair(NOW), { headsDetached: 0, groupsRemoved: 1 });
  assert.deepEqual(ids(told).slice(3), [swept.id, repaired.id]);
  assert.ok(told.every((entry) => entry.present === false));
});

test('archiving the members is not a delete: the group stays and nothing is told', () => {
  const { db, repo, conv, told } = setup();
  conv('conv-a');
  conv('conv-b');
  const group = repo.createGroup({ name: 'Archived batch', conversationIds: ['conv-a', 'conv-b'] }, NOW);
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id IN ('conv-a', 'conv-b')`).run();
  assert.equal(repo.sweepEmpty(), 0);
  assert.deepEqual(repo.repair(NOW), { headsDetached: 0, groupsRemoved: 0 });
  assert.ok(repo.getGroup(group.id));
  assert.deepEqual(told, []);
});

test('an owner group an agent empties is kept and not told; an agent-made group it empties goes and is told', () => {
  const { repo, conv, told } = setup();
  conv('conv-a');
  conv('conv-b');
  const owners = repo.createGroup({ name: 'Owner made', conversationIds: ['conv-a'] }, NOW);
  repo.setMembership('conv-a', null, NOW, { keepOwnerGroups: true });
  assert.ok(repo.getGroup(owners.id).keptEmptyAt);
  const agents = repo.createGroup({ name: 'Agent made', conversationIds: ['conv-b'], agentMade: true }, NOW);
  repo.setMembership('conv-b', null, NOW, { keepOwnerGroups: true });
  assert.equal(repo.getGroup(agents.id), null);
  assert.deepEqual(ids(told), [agents.id]);
});

test('a hook that throws or rejects is logged, the delete stands, and the caller gets its answer', async () => {
  let calls = 0;
  const { repo, conv, logged } = setup({ hook: () => { calls += 1; throw new Error('detach failed'); } });
  conv('conv-a');
  const group = repo.createGroup({ name: 'Batch', conversationIds: ['conv-a'] }, NOW);
  assert.deepEqual(repo.setMembership('conv-a', null, NOW), { ok: true, changed: true, groupId: null, previousGroupId: group.id });
  assert.equal(repo.getGroup(group.id), null);
  assert.equal(calls, 1);
  assert.deepEqual(logged, ['[projects] group delete hook: detach failed']);

  const rejecting = setup({ hook: () => Promise.reject(new Error('notice failed')) });
  rejecting.conv('conv-b');
  const other = rejecting.repo.createGroup({ name: 'Other', conversationIds: ['conv-b'] }, NOW);
  assert.equal(rejecting.repo.dissolveGroup(other.id), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rejecting.logged, ['[projects] group delete hook: notice failed']);
});

test('a call that throws rolls its deletes back and tells nothing; no hook keeps the old behaviour', () => {
  const { db, repo, conv, told } = setup();
  conv('conv-a');
  const group = repo.createGroup({ name: 'Batch', conversationIds: ['conv-a'] }, NOW);
  // A create that fails after its member left the old group (the insert of a
  // second group under a taken id is forced to fail by a trigger).
  db.exec(`CREATE TRIGGER fail_second_insert BEFORE UPDATE OF group_id ON conversations
    WHEN NEW.group_id IS NOT NULL AND NEW.group_id <> '${group.id}' BEGIN SELECT RAISE(ABORT, 'forced'); END`);
  assert.throws(() => repo.createGroup({ name: 'Fails', conversationIds: ['conv-a'] }, NOW), /forced/);
  assert.ok(repo.getGroup(group.id), 'the rollback brought the old group back');
  assert.deepEqual(told, []);

  const plain = createConversationGroupRepository(db);
  db.exec(`DROP TRIGGER fail_second_insert`);
  assert.equal(plain.dissolveGroup(group.id), true);
  assert.deepEqual(told, []);
});

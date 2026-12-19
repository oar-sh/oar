import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PEER_ROUTES, REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { GROUP_LINKS_TABLE } from '../migrations/0068-project-group-links.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { createGroupDeleteHook } from './project-group-system.mjs';
import { createProjectParts } from './project-tool.mjs';
import {
  GROUP_LINK_ACTION,
  PROJECTS_WITH_GROUP_LINKS,
  createGroupLinkHandlers,
  createGroupLinkMirror,
  createGroupLinkParts,
  createGroupLinkSender,
  groupPresence,
} from './project-group-links.mjs';

const SELF = 'relay-g-instance';
const HOME = 'relay-h-instance';
const OTHER_HOME = 'relay-k-instance';
const PROJECT = 'prj_home0001';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };

function database() {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

function addGroup(db, id) {
  db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES (?, ?, NULL, 'x', 'x')`).run(id, id);
}

const rows = (db) => db.prepare(`SELECT home_relay_id, project_id, group_id, project_key, project_name, attached, home_seq FROM ${GROUP_LINKS_TABLE} ORDER BY home_relay_id, project_id, group_id`).all();
const notice = (values = {}) => ({ projectId: PROJECT, groupId: 'grp_1', attached: true, projectKey: 'alpha', projectName: 'Alpha', seq: 5, ...values });
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

test('group_link is a peer path and a peer route, at tracker level 5', () => {
  assert.equal(REMOTE_RELAY_PROJECT_PEER_PATHS[GROUP_LINK_ACTION], '/api/remote-projects/group-link');
  assert.ok(REMOTE_RELAY_PEER_ROUTES.includes('POST /api/remote-projects/group-link'));
  assert.equal(PROJECTS_WITH_GROUP_LINKS, 5);
});

test('the mirror: newer wins, a detach is kept as a tombstone, crossing notices end right', () => {
  const db = database();
  addGroup(db, 'grp_1');
  const mirror = createGroupLinkMirror({ database: () => db, now: () => Date.parse('2026-12-18T10:00:00Z') });

  assert.deepEqual(mirror.apply(HOME, notice()), { applied: true, attached: true });
  assert.deepEqual(mirror.apply(HOME, notice()), { applied: false, attached: true, stale: true });
  // The detach (seq 7) arrives before the older attach (seq 6): the attach does not bring the row back.
  assert.deepEqual(mirror.apply(HOME, notice({ attached: false, seq: 7, projectKey: '', projectName: '' })), { applied: true, attached: false });
  assert.deepEqual(mirror.apply(HOME, notice({ seq: 6 })), { applied: false, attached: false, stale: true });
  // A detach without key or name keeps the stored ones.
  assert.deepEqual(rows(db), [{ home_relay_id: HOME, project_id: PROJECT, group_id: 'grp_1', project_key: 'alpha', project_name: 'Alpha', attached: 0, home_seq: 7 }]);
  // Another home's detach for the same project id and group is its own row; its seq orders only its own.
  assert.deepEqual(mirror.apply(OTHER_HOME, notice({ attached: false, seq: 1 })), { applied: true, attached: false });
  assert.equal(mirror.read(OTHER_HOME, PROJECT, 'grp_1').home_seq, 1);
  assert.equal(mirror.read(HOME, PROJECT, 'grp_1').attached, 0);
  assert.equal(mirror.read(HOME, PROJECT, 'grp_1').updated_at, '2026-12-18T10:00:00.000Z');
});

test('the mirror: a group read and absent is not stored; key and name are clipped', () => {
  const db = database();
  addGroup(db, 'grp_1');
  const mirror = createGroupLinkMirror({ database: () => db });
  assert.deepEqual(mirror.apply(HOME, notice({ groupId: 'grp_gone' })), { applied: false, attached: false, missing: true });
  assert.deepEqual(mirror.apply(HOME, notice({ groupId: 'grp_gone', attached: false })), { applied: false, attached: false, missing: true });
  assert.deepEqual(rows(db), []);
  mirror.apply(HOME, notice({ projectKey: 'k'.repeat(60), projectName: 'n'.repeat(200) }));
  const row = mirror.read(HOME, PROJECT, 'grp_1');
  assert.equal(row.project_key.length, 40);
  assert.equal(row.project_name.length, 120);
  // A row the mirror has is detached even once its group is gone.
  db.prepare(`DELETE FROM conversation_groups WHERE id = 'grp_1'`).run();
  assert.deepEqual(mirror.apply(HOME, notice({ attached: false, seq: 9 })), { applied: true, attached: false });
});

test('groupPresence: missing only when the group table was read; unknown is stored', () => {
  const db = database();
  addGroup(db, 'grp_1');
  assert.equal(groupPresence(db, 'grp_1'), 'present');
  assert.equal(groupPresence(db, 'grp_2'), 'missing');
  assert.equal(groupPresence(null, 'grp_1'), 'unknown');
  db.exec('DROP TABLE conversation_groups');
  assert.equal(groupPresence(db, 'grp_2'), 'unknown');
  const mirror = createGroupLinkMirror({ database: () => db });
  assert.deepEqual(mirror.apply(HOME, notice({ groupId: 'grp_2' })), { applied: true, attached: true });
});

test('the mirror without its table answers unavailable and stores nothing', () => {
  const db = database();
  db.exec(`DROP TABLE ${GROUP_LINKS_TABLE}`);
  const mirror = createGroupLinkMirror({ database: () => db });
  assert.deepEqual(mirror.apply(HOME, notice()), { applied: false, attached: false, unavailable: true });
  assert.deepEqual(mirror.groupDeleted('grp_1'), []);
  assert.equal(mirror.read(HOME, PROJECT, 'grp_1'), null);
  assert.deepEqual(createGroupLinkMirror({ database: () => null }).apply(HOME, notice()), { applied: false, attached: false, unavailable: true });
});

test('a group deleted here detaches its attached rows and names their homes; the seq stays', () => {
  const db = database();
  addGroup(db, 'grp_1');
  addGroup(db, 'grp_2');
  const mirror = createGroupLinkMirror({ database: () => db });
  mirror.apply(HOME, notice());
  mirror.apply(OTHER_HOME, notice({ projectId: 'prj_other01', seq: 3 }));
  mirror.apply(HOME, notice({ projectId: 'prj_old0001', attached: false }));
  mirror.apply(HOME, notice({ groupId: 'grp_2' }));
  assert.deepEqual(mirror.groupDeleted('grp_1'), [
    { homeRelayId: HOME, projectId: PROJECT },
    { homeRelayId: OTHER_HOME, projectId: 'prj_other01' },
  ]);
  assert.deepEqual(rows(db).map((row) => [row.home_relay_id, row.project_id, row.group_id, row.attached, row.home_seq]), [
    [HOME, 'prj_home0001', 'grp_1', 0, 5],
    [HOME, 'prj_home0001', 'grp_2', 1, 5],
    [HOME, 'prj_old0001', 'grp_1', 0, 5],
    [OTHER_HOME, 'prj_other01', 'grp_1', 0, 3],
  ]);
  assert.deepEqual(mirror.groupDeleted('grp_1'), []);
});

test('selfLinks: attached rows with the home name; an unpaired home greyed, dropped after 30 days, cleared when paired again', () => {
  const db = database();
  addGroup(db, 'grp_1');
  addGroup(db, 'grp_2');
  const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
  const mirror = createGroupLinkMirror({ database: () => db, now: () => clock.now });
  mirror.apply(HOME, notice());
  mirror.apply(HOME, notice({ projectId: 'prj_old0001', attached: false }));
  mirror.apply(OTHER_HOME, notice({ projectId: 'prj_other01', groupId: 'grp_2', projectKey: 'beta', projectName: 'Beta', seq: 3 }));
  const both = [{ relayId: HOME, name: 'Home' }, { relayId: OTHER_HOME, name: '' }];
  assert.deepEqual(mirror.selfLinks(both), [
    { homeRelayId: HOME, homeName: 'Home', projectId: PROJECT, projectKey: 'alpha', projectName: 'Alpha', groupId: 'grp_1', greyed: false },
    { homeRelayId: OTHER_HOME, homeName: null, projectId: 'prj_other01', projectKey: 'beta', projectName: 'Beta', groupId: 'grp_2', greyed: false },
  ]);
  assert.equal(mirror.read(HOME, PROJECT, 'grp_1').unpaired_since, null);

  // HOME unpaired: greyed, marked once (a later list keeps the first time).
  const onlyOther = [{ relayId: OTHER_HOME, name: 'Other' }];
  assert.deepEqual(mirror.selfLinks(onlyOther).map((row) => [row.homeRelayId, row.homeName, row.greyed]), [[HOME, null, true], [OTHER_HOME, 'Other', false]]);
  clock.now += 10 * 24 * 3600_000;
  mirror.selfLinks(onlyOther);
  assert.equal(mirror.read(HOME, PROJECT, 'grp_1').unpaired_since, '2026-12-01T10:00:00.000Z');
  assert.equal(mirror.read(HOME, 'prj_old0001', 'grp_1').unpaired_since, '2026-12-01T10:00:00.000Z');

  // Paired again: cleared; unpaired again: the 30 days count from then.
  mirror.selfLinks(both);
  assert.equal(mirror.read(HOME, PROJECT, 'grp_1').unpaired_since, null);
  mirror.selfLinks(onlyOther);
  clock.now += 30 * 24 * 3600_000 - 1;
  assert.equal(mirror.selfLinks(onlyOther).length, 2, 'not yet 30 days');
  clock.now += 1;
  assert.deepEqual(mirror.selfLinks(onlyOther).map((row) => row.homeRelayId), [OTHER_HOME]);
  assert.deepEqual(rows(db).map((row) => row.home_relay_id), [OTHER_HOME], 'detached rows of that home go too');
  // Nothing paired (or no list): the last home is greyed and marked, not dropped.
  assert.deepEqual(mirror.selfLinks('not a list').map((row) => [row.homeRelayId, row.greyed]), [[OTHER_HOME, true]]);
  assert.equal(rows(db).length, 1);
});

test('selfLinks writes only when the paired set or the homes changed, or a drop is due', () => {
  const ran = [];
  const db = new Database(':memory:', { verbose: (sql) => ran.push(String(sql)) });
  applySchema(db);
  addGroup(db, 'grp_1');
  const clock = { now: Date.parse('2026-12-01T10:00:00Z') };
  const mirror = createGroupLinkMirror({ database: () => db, now: () => clock.now });
  mirror.apply(HOME, notice());
  mirror.apply(OTHER_HOME, notice({ projectId: 'prj_other01', seq: 2 }));
  const onlyOther = [{ relayId: OTHER_HOME, name: 'Other' }];
  const writes = () => ran.filter((sql) => /^\s*(UPDATE|DELETE|INSERT)\b/i.test(sql));
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;

  ran.length = 0;
  mirror.selfLinks(onlyOther);
  assert.ok(writes().length > 0, 'the first call sweeps');
  assert.equal(mirror.read(HOME, PROJECT, 'grp_1').unpaired_since, '2026-12-01T10:00:00.000Z');

  // The same paired set again, a day later: only reads.
  clock.now += 24 * 3600_000;
  const before = changes();
  ran.length = 0;
  assert.deepEqual(mirror.selfLinks([{ relayId: OTHER_HOME, name: 'Other renamed' }]).map((row) => [row.homeRelayId, row.homeName, row.greyed]),
    [[HOME, null, true], [OTHER_HOME, 'Other renamed', false]]);
  assert.deepEqual(writes(), []);
  assert.equal(changes(), before);

  // A new home in the mirror sweeps again; then quiet until the drop is due.
  addGroup(db, 'grp_2');
  mirror.apply('relay-new-instance', notice({ groupId: 'grp_2', seq: 1 }));
  ran.length = 0;
  mirror.selfLinks(onlyOther);
  assert.ok(writes().length > 0, 'a new home sweeps');
  ran.length = 0;
  mirror.selfLinks(onlyOther);
  assert.deepEqual(writes(), []);
  clock.now = Date.parse('2026-12-31T10:00:00Z');
  ran.length = 0;
  assert.deepEqual(mirror.selfLinks(onlyOther).map((row) => row.homeRelayId), [OTHER_HOME, 'relay-new-instance']);
  assert.ok(writes().some((sql) => /^\s*DELETE\b/i.test(sql)), 'the due drop runs with the same paired set');
  assert.equal(mirror.read(HOME, PROJECT, 'grp_1'), null);
});

test('selfLinks without the table answers an empty list', () => {
  const db = database();
  db.exec(`DROP TABLE ${GROUP_LINKS_TABLE}`);
  assert.deepEqual(createGroupLinkMirror({ database: () => db }).selfLinks([]), []);
  assert.deepEqual(createGroupLinkMirror({ database: () => null }).selfLinks([]), []);
});

function handlerSetup() {
  const db = database();
  addGroup(db, 'grp_1');
  const service = createProjectService({ db, selfRelayId: SELF });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  const alpha = service.readProject('alpha').project.id;
  const groupLinks = createGroupLinkParts({ database: () => db, logger: quiet });
  const parts = { service: () => service, groupLinks: () => groupLinks };
  const handle = createGroupLinkHandlers({ parts })[GROUP_LINK_ACTION];
  const call = (args, relayId = HOME, relayName = 'relay H') => handle({ relayId, relayName, body: { args } });
  return { db, service, alpha, call };
}

test('group_link from a home writes only that home\'s rows', async () => {
  const { db, call } = handlerSetup();
  assert.deepEqual(await call(notice()), { projectId: PROJECT, groupId: 'grp_1', applied: true, attached: true });
  assert.deepEqual(await call(notice({ attached: false, reason: 'deleted', seq: 6 }), OTHER_HOME), {
    projectId: PROJECT, groupId: 'grp_1', applied: true, attached: false,
  });
  assert.deepEqual(rows(db).map((row) => [row.home_relay_id, row.attached]), [[HOME, 1], [OTHER_HOME, 0]]);
  assert.deepEqual(await call(notice({ groupId: 'grp_none' })), { projectId: PROJECT, groupId: 'grp_none', applied: false, attached: false, missing: true });
  // Naming itself as the home is fine; naming another relay is refused.
  assert.equal((await call(notice({ seq: 8, homeRelayId: HOME }))).applied, true);
  await assert.rejects(call(notice({ seq: 9, homeRelayId: OTHER_HOME })), code(PROJECT_ERRORS.ownerOnly));
});

test('group_link refuses what it cannot read', async () => {
  const { call } = handlerSetup();
  const refused = [
    notice({ projectId: 'proj-1' }),
    notice({ groupId: '' }),
    notice({ groupId: 'g'.repeat(201) }),
    notice({ attached: 'yes' }),
    notice({ attached: false, reason: 'moved' }),
    notice({ reason: 'deleted' }),
    notice({ seq: 0 }),
    notice({ seq: 1.5 }),
    notice({ seq: '5' }),
  ];
  for (const args of refused) await assert.rejects(call(args), code(PROJECT_ERRORS.invalid), JSON.stringify(args).slice(0, 80));
});

test('group_link group_deleted: the home detaches the caller\'s own group through the system method', async () => {
  const { db, service, alpha, call } = handlerSetup();
  service.attachGroup(owner, 'alpha', { relayId: HOME, groupId: 'grp_far' });
  service.attachGroup(owner, 'alpha', { relayId: OTHER_HOME, groupId: 'grp_far' });
  const deleted = { projectId: alpha, groupId: 'grp_far', attached: false, reason: 'group_deleted' };
  // Another relay cannot detach the group of the same id on relay H.
  assert.deepEqual(await call(deleted, OTHER_HOME, 'relay K'), { projectId: alpha, groupId: 'grp_far', detached: true });
  assert.deepEqual(db.prepare(`SELECT relay_id FROM project_groups WHERE project_id = ?`).all(alpha), [{ relay_id: HOME }]);
  const last = service.readHistory('alpha', { limit: 1 }).entries.at(-1);
  assert.equal(last.actor.kind, 'relay');
  assert.equal(last.actor.relayId, OTHER_HOME);
  assert.equal(last.actor.reason, 'group_deleted');
  // Again: unchanged. An unknown project: unchanged, and said so. No seq is needed.
  assert.deepEqual(await call(deleted, OTHER_HOME), { projectId: alpha, groupId: 'grp_far', detached: false });
  assert.deepEqual(await call({ ...deleted, projectId: 'prj_unknown1' }, HOME), { projectId: 'prj_unknown1', groupId: 'grp_far', detached: false, projectMissing: true });
  await assert.rejects(call({ ...deleted, attached: true }), code(PROJECT_ERRORS.invalid));
});

test('a move in the mirror: adopt rows of the new home at seq 0, forget the project, repoint a home\'s rows', () => {
  const db = database();
  addGroup(db, 'grp_1');
  addGroup(db, 'grp_2');
  const mirror = createGroupLinkMirror({ database: () => db });
  const table = () => rows(db).map((row) => [row.home_relay_id, row.project_id, row.group_id, row.attached, row.home_seq]);

  // adopt: one row per group, attached at home_seq 0, key and name kept; a row of the new home there already stays.
  mirror.apply(OTHER_HOME, notice({ groupId: 'grp_2', seq: 4 }));
  assert.equal(mirror.adopt(OTHER_HOME, { projectId: PROJECT, groupIds: ['grp_1', 'grp_2', 'grp_1'], projectKey: 'alpha', projectName: 'Alpha' }), 1);
  assert.deepEqual(table(), [[OTHER_HOME, PROJECT, 'grp_1', 1, 0], [OTHER_HOME, PROJECT, 'grp_2', 1, 4]]);
  assert.equal(mirror.read(OTHER_HOME, PROJECT, 'grp_1').project_name, 'Alpha');
  // The new home's first notice wins, whatever its seq.
  assert.deepEqual(mirror.apply(OTHER_HOME, notice({ attached: false, seq: 1 })), { applied: true, attached: false });

  // forget: every row of the project goes, other projects stay.
  mirror.apply(HOME, notice({ projectId: 'prj_keep0001' }));
  assert.equal(mirror.forget(PROJECT), 2);
  assert.deepEqual(table(), [[HOME, 'prj_keep0001', 'grp_1', 1, 5]]);

  // repoint: the old home's rows go to the new home at seq 0, attached or not; a row the new home has wins.
  mirror.apply(HOME, notice());
  mirror.apply(HOME, notice({ groupId: 'grp_2', attached: false, seq: 6 }));
  mirror.apply(OTHER_HOME, notice({ groupId: 'grp_2', attached: false, seq: 3 }));
  assert.equal(mirror.repoint(HOME, PROJECT, OTHER_HOME), 1);
  assert.deepEqual(table(), [[HOME, 'prj_keep0001', 'grp_1', 1, 5], [OTHER_HOME, PROJECT, 'grp_1', 1, 0], [OTHER_HOME, PROJECT, 'grp_2', 0, 3]]);
  assert.equal(mirror.repoint(OTHER_HOME, PROJECT, OTHER_HOME), 0);
  assert.equal(mirror.repoint(OTHER_HOME, 'not-a-project', HOME), 0);
  assert.equal(createGroupLinkMirror({ database: () => null }).repoint(HOME, PROJECT, OTHER_HOME), 0);
});

test('an attach of a home drops other homes\' rows of that project and group; a detach or a stale one never', () => {
  const db = database();
  addGroup(db, 'grp_1');
  addGroup(db, 'grp_2');
  const mirror = createGroupLinkMirror({ database: () => db });
  const table = () => rows(db).map((row) => [row.home_relay_id, row.group_id, row.attached, row.home_seq]);
  mirror.apply(HOME, notice());
  mirror.apply(HOME, notice({ groupId: 'grp_2' }));
  assert.deepEqual(mirror.apply(OTHER_HOME, notice({ attached: false, seq: 2 })), { applied: true, attached: false });
  assert.deepEqual(mirror.apply(OTHER_HOME, notice({ seq: 2 })), { applied: false, attached: false, stale: true });
  assert.deepEqual(table(), [[HOME, 'grp_1', 1, 5], [HOME, 'grp_2', 1, 5], [OTHER_HOME, 'grp_1', 0, 2]]);
  // OTHER_HOME attaches (it keeps the project now): HOME's row of grp_1 goes, grp_2's stays.
  assert.deepEqual(mirror.apply(OTHER_HOME, notice({ seq: 3 })), { applied: true, attached: true });
  assert.deepEqual(table(), [[HOME, 'grp_2', 1, 5], [OTHER_HOME, 'grp_1', 1, 3]]);
  // The heal of HOME naming grp_1 takes it back; a heal naming nothing drops no other home's row.
  assert.equal(mirror.heal(HOME, { projectId: PROJECT, groups: ['grp_1', 'grp_2'], seq: 9 }).healed, true);
  assert.deepEqual(table(), [[HOME, 'grp_1', 1, 9], [HOME, 'grp_2', 1, 9]]);
  assert.equal(mirror.heal(OTHER_HOME, { projectId: PROJECT, groups: [], seq: 10 }).healed, true);
  assert.deepEqual(table(), [[HOME, 'grp_1', 1, 9], [HOME, 'grp_2', 1, 9]]);
});

test('a stale heal of a home drops no other home\'s row', () => {
  const db = database();
  addGroup(db, 'grp_1');
  const mirror = createGroupLinkMirror({ database: () => db });
  const table = () => rows(db).map((row) => [row.home_relay_id, row.attached, row.home_seq]);
  mirror.apply(OTHER_HOME, notice({ seq: 3 }));
  mirror.apply(HOME, notice({ attached: false, seq: 10 }));
  assert.deepEqual(table(), [[HOME, 0, 10], [OTHER_HOME, 1, 3]]);
  // HOME's heal at seq 9 names the group: its row stays at seq 10, and OTHER_HOME's attached row survives.
  assert.equal(mirror.heal(HOME, { projectId: PROJECT, groups: ['grp_1'], seq: 9 }).healed, true);
  assert.deepEqual(table(), [[HOME, 0, 10], [OTHER_HOME, 1, 3]]);
});

test('group_link: a notice naming a home that is not the caller is refused and drops nothing', async () => {
  const { db, call } = handlerSetup();
  const THIRD = 'relay-t-instance';
  await call(notice());
  await assert.rejects(call(notice({ seq: 9, homeRelayId: THIRD }), OTHER_HOME), code(PROJECT_ERRORS.ownerOnly));
  await assert.rejects(call(notice({ seq: 9, homeRelayId: HOME }), OTHER_HOME), code(PROJECT_ERRORS.ownerOnly));
  assert.deepEqual(rows(db).map((row) => [row.home_relay_id, row.attached, row.home_seq]), [[HOME, 1, 5]]);
});

function fakePeers(entries) {
  const listeners = new Set();
  const calls = [];
  const replies = [];
  const registry = {
    list: async () => entries,
    onOnline: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const client = {
    request: async (entry, method, path, options) => {
      calls.push({ relayId: entry.relayId, method, path, args: options.body.args });
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return next ?? { ok: true };
    },
  };
  return { registry, client, calls, replies, online: (entry) => { for (const listener of listeners) listener(entry); }, listeners };
}

const remoteError = (code, status) => Object.assign(new Error(code), { name: 'RemoteRelayError', code, status });
const paired = (values = {}) => ({ id: 'rr_1', relayId: HOME, name: 'relay H', projectsLevel: PROJECTS_WITH_GROUP_LINKS, lastStatus: 'online', ...values });

test('the sender: only to a paired relay at level 5 that answers; group_link on its path', async () => {
  const peers = fakePeers([
    paired(),
    paired({ id: 'rr_2', relayId: 'relay-old', projectsLevel: 4 }),
    paired({ id: 'rr_3', relayId: 'relay-held', identityHold: true }),
    paired({ id: 'rr_4', relayId: 'relay-off', lastStatus: 'offline' }),
  ]);
  const sender = createGroupLinkSender({ registry: peers.registry, client: peers.client, logger: quiet });
  const args = { projectId: PROJECT, groupId: 'grp_1', attached: true, seq: 2 };
  peers.replies.push({ projectId: PROJECT, groupId: 'grp_1', applied: true, attached: true });
  assert.deepEqual(await sender.send(HOME, args), { outcome: 'sent', answer: { projectId: PROJECT, groupId: 'grp_1', applied: true, attached: true } });
  assert.deepEqual(peers.calls, [{ relayId: HOME, method: 'POST', path: REMOTE_RELAY_PROJECT_PEER_PATHS.group_link, args }]);
  assert.deepEqual(await sender.send('relay-old', args), { outcome: 'dropped', reason: 'too_old' });
  assert.deepEqual(await sender.send('relay-held', args, { hold: true }), { outcome: 'dropped', reason: 'identity_hold' });
  assert.deepEqual(await sender.send('relay-off', args), { outcome: 'dropped', reason: 'unreachable' });
  assert.deepEqual(await sender.send('relay-none', args), { outcome: 'dropped', reason: 'not_paired' });
  assert.equal(peers.calls.length, 1, 'nothing goes to a relay below level 5 or one that does not answer');
  // An OAR without the route, and a refusal: dropped, never held.
  peers.replies.push(remoteError(REMOTE_RELAY_ERROR_CODES.notFound, 404), remoteError('PROJECT_INVALID', 400));
  assert.deepEqual(await sender.send(HOME, args, { hold: true }), { outcome: 'dropped', reason: 'too_old' });
  assert.deepEqual(await sender.send(HOME, args, { hold: true }), { outcome: 'dropped', reason: 'PROJECT_INVALID' });
  assert.deepEqual(sender.held(HOME), []);
  assert.deepEqual(await createGroupLinkSender({}).send(HOME, args), { outcome: 'dropped', reason: 'not_paired' });
});

test('the sender holds a group-deleted notice for a home that does not answer and sends it on its online edge', async () => {
  const entries = [paired({ lastStatus: 'offline' })];
  const peers = fakePeers(entries);
  const sender = createGroupLinkSender({ registry: peers.registry, client: peers.client, logger: quiet, maxPerRelay: 2 });
  sender.start();
  const deleted = (projectId) => ({ projectId, groupId: 'grp_1', attached: false, reason: 'group_deleted' });
  assert.deepEqual(await sender.send(HOME, deleted('prj_a000001'), { hold: true }), { outcome: 'held', reason: 'unreachable' });
  assert.deepEqual(await sender.send(HOME, deleted('prj_b000001'), { hold: true }), { outcome: 'held', reason: 'unreachable' });
  // The same project and group again replaces its notice; past the cap the oldest goes.
  assert.deepEqual(await sender.send(HOME, deleted('prj_a000001'), { hold: true }), { outcome: 'held', reason: 'unreachable' });
  assert.deepEqual(await sender.send(HOME, deleted('prj_c000001'), { hold: true }), { outcome: 'held', reason: 'unreachable' });
  assert.deepEqual(sender.held(HOME).map((args) => args.projectId), ['prj_a000001', 'prj_c000001']);
  assert.equal(peers.calls.length, 0);

  // Online again: what is held goes out, oldest first; a failure that says nothing is held again.
  entries[0].lastStatus = 'online';
  peers.replies.push({ detached: true }, remoteError(REMOTE_RELAY_ERROR_CODES.offline, 503));
  peers.online(entries[0]);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(peers.calls.map((call) => call.args.projectId), ['prj_a000001', 'prj_c000001']);
  assert.deepEqual(sender.held(HOME).map((args) => args.projectId), ['prj_c000001']);
  await sender.flush(HOME);
  assert.deepEqual(sender.held(HOME), []);
  sender.stop();
  assert.equal(peers.listeners.size, 0);
});

test('createProjectParts: a group deleted here detaches the mirror rows; the homes are told once the sender is in', async () => {
  const db = database();
  addGroup(db, 'grp_1');
  const hook = createGroupDeleteHook({ log: () => {} });
  const groups = createConversationGroupRepository(db, { onGroupDeleted: hook.onGroupDeleted });
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: quiet, groupDeletes: hook });
  parts.groupLinks().mirror().apply(HOME, notice());
  assert.equal(groups.sweepEmpty(), 1);
  assert.equal(parts.groupLinks().mirror().read(HOME, PROJECT, 'grp_1').attached, 0);
  assert.deepEqual(parts.groupLinks().waiting(), [{ homeRelayId: HOME, projectId: PROJECT, groupId: 'grp_1', attached: false, reason: 'group_deleted' }]);

  const sent = [];
  const sender = { send: async (relayId, args, options) => { sent.push([relayId, args, options]); return { outcome: 'sent' }; } };
  assert.equal(parts.groupLinks().useSender(sender), true);
  assert.equal(parts.groupLinks().useSender({ send: async () => ({}) }), false, 'one sender per relay');
  assert.deepEqual(sent, [[HOME, { projectId: PROJECT, groupId: 'grp_1', attached: false, reason: 'group_deleted' }, { hold: true }]]);
  assert.deepEqual(parts.groupLinks().waiting(), []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { GROUP_ATTACH_TIMEOUT_MS, createGroupLinkNotices, createRemoteGroupAttach } from './project-group-attach.mjs';
import { PROJECTS_WITH_GROUP_LINKS } from './project-group-links.mjs';
import { GROUPS_PATH } from './remote-relay-group-gate.mjs';
import { createProjectParts } from './project-tool.mjs';
import { createProjectOwnerOps } from './project-owner-ops.mjs';

// A group of another relay attached to a project here (its home): checked
// on that relay first, never stored when refused; detached without asking
// it; that relay told by group_link after an attach, a detach or the
// project's delete.

const SELF = 'relay-a-instance';
const OTHER = 'relay-b-instance';
const SEEN = '2026-12-01T07:00:00.000Z';
const quiet = { log() {}, warn() {} };
const owner = { kind: 'person' };
const viaB = { kind: 'person', viaRelayId: OTHER, relayName: 'relay B' };
const wid = (sent) => `${OTHER}:owner:${sent}`;

/**
 * Relay B as this relay's registry and client see it. `now` is what its
 * identity says when read live; `list` its group list's answer (or a
 * thrown error).
 */
function relayB(options = {}) {
  const state = {
    entry: { id: 'r-b', relayId: OTHER, name: 'relay B', url: 'https://relay-b.example.test', lastStatus: 'online', lastSeenAt: SEEN, projectsLevel: PROJECTS_WITH_GROUP_LINKS },
    now: { lastStatus: 'online', relayId: OTHER, projectsLevel: PROJECTS_WITH_GROUP_LINKS, lastSeenAt: SEEN },
    groups: [{ id: 'grp-b', name: 'Beds on B', memberCount: 2 }],
    listError: null,
    ...options,
  };
  const checks = [];
  const reads = [];
  const registry = {
    list: () => (state.entry && !state.entry.inboundOnly ? [state.entry] : []),
    listAll: () => (state.entry ? [state.entry] : []),
    get: (id) => (state.entry?.id === id ? state.entry : null),
    check: async (id, opts) => {
      checks.push({ id, timeoutMs: opts?.timeoutMs });
      if (state.now instanceof Error) throw state.now;
      return { ...state.entry, ...state.now };
    },
    selfName: () => 'relay A',
  };
  const client = {
    async request(entry, method, path, opts) {
      reads.push({ relayId: entry.relayId, method, path, timeoutMs: opts?.timeoutMs });
      if (state.listError) throw state.listError;
      return { ok: true, groups: state.groups };
    },
  };
  return { state, checks, reads, registry, client };
}

const failure = (code, status) => Object.assign(new Error(code), { code, status });

test('a paired relay\'s group: its identity read live, at level 5, then its group list', async () => {
  const b = relayB();
  const attach = createRemoteGroupAttach({ registry: b.registry, client: b.client, relayName: () => 'relay A' });
  assert.deepEqual(await attach.check(OTHER, 'grp-b'), { group: { relayId: OTHER, groupId: 'grp-b' }, relayName: 'relay B', groupName: 'Beds on B' });
  assert.deepEqual(b.checks, [{ id: 'r-b', timeoutMs: GROUP_ATTACH_TIMEOUT_MS }]);
  assert.deepEqual(b.reads, [{ relayId: OTHER, method: 'GET', path: GROUPS_PATH, timeoutMs: GROUP_ATTACH_TIMEOUT_MS }]);
});

test('the refusals: not paired, inbound only, offline, another relay id, older, not listed, the group missing', async () => {
  const notPaired = { status: 409, code: CODES.unknown, error: 'relay A cannot reach relay B: pair it both ways to attach its groups.' };
  // A relay id with no entry here is named by its start.
  const unnamed = { ...notPaired, error: 'relay A cannot reach relay-b-: pair it both ways to attach its groups.' };
  const cases = [
    ['no registry', null, unnamed],
    ['not paired', { entry: null }, unnamed],
    ['inbound only', { entry: { id: 'r-b', relayId: OTHER, name: 'relay B', inboundOnly: true } }, notPaired],
    ['held for the owner', { entry: { id: 'r-b', relayId: OTHER, name: 'relay B', identityHold: true } }, notPaired],
    ['its key refused', { now: { lastStatus: 'unauthorized', relayId: OTHER } }, notPaired],
    ['offline', { now: { lastStatus: 'offline', relayId: OTHER, lastSeenAt: SEEN } },
      { status: 503, code: CODES.offline, error: `relay B is offline (last seen ${SEEN}): its groups can be attached when it is back. Nothing was changed.`, details: { relayId: OTHER, lastSeenAt: SEEN } }],
    ['the check throws', { now: new Error('boom') },
      { status: 503, code: CODES.offline, error: `relay B is offline (last seen ${SEEN}): its groups can be attached when it is back. Nothing was changed.`, details: { relayId: OTHER, lastSeenAt: SEEN } }],
    ['reinstalled: another relay id', { now: { lastStatus: 'online', relayId: 'relay-b-new', projectsLevel: 5 } }, notPaired],
    ['older', { now: { lastStatus: 'online', relayId: OTHER, projectsLevel: PROJECTS_WITH_GROUP_LINKS - 1 } },
      { status: 409, code: CODES.unsupported, error: 'relay B runs an older OAR: update it to attach its groups.' }],
    ['its list refuses the key', { listError: failure(CODES.unauthorized, 401) }, notPaired],
    ['its list does not answer', { listError: failure(CODES.offline, 0) },
      { status: 503, code: CODES.offline, error: 'relay B did not answer when asked for its groups: try again when it is back. Nothing was changed.', details: { relayId: OTHER } }],
    ['its list answers wrong', { listError: failure('REMOTE_RELAY_HTTP_400', 400) },
      { status: 502, code: CODES.unsupported, error: 'relay B could not list its groups. Nothing was changed.', details: { relayId: OTHER } }],
    ['the group is not there', { groups: [{ id: 'grp-other', name: 'Other' }] },
      { status: 404, code: CODES.notFound, error: 'There is no such group on relay B.' }],
  ];
  for (const [what, options, want] of cases) {
    const b = relayB(options || {});
    const attach = createRemoteGroupAttach(options === null ? { relayName: () => 'relay A' } : { registry: b.registry, client: b.client, relayName: () => 'relay A' });
    const { status, code, error, details } = want;
    assert.deepEqual(await attach.check(OTHER, 'grp-b'), { refused: { status, body: { ok: false, error, code, ...(details ? { details } : {}) } } }, what);
  }
});

// Project alpha here with this relay's group grp-1; relay B as above; the
// group_link sender a recorder.
function setup(options = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: SELF, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.updateProject(owner, 'alpha', { state: 'active' });
  const sent = [];
  assert.equal(parts.groupLinks().useSender({ send: (relayId, args, opts) => { sent.push({ relayId, args, opts }); return { outcome: 'sent' }; } }), true);
  const b = relayB(options);
  const ops = createProjectOwnerOps({ parts, registry: b.registry, client: b.client, relayName: () => 'relay A', groupExists: (id) => id === 'grp-1', logger: quiet });
  const project = () => service.readProject('alpha', { historyLimit: 0 });
  const rows = () => db.prepare('SELECT relay_id, group_id FROM project_groups').all();
  const stored = () => db.prepare('SELECT write_id FROM project_write_results ORDER BY write_id').all().map((row) => row.write_id);
  const lastSeq = () => db.prepare('SELECT MAX(seq) AS seq FROM project_history').get().seq;
  return { db, parts, service, ops, b, sent, project, rows, stored, lastSeq };
}

test('attach and detach of relay B\'s group: written here, B told after each by group_link; unchanged tells nobody', async () => {
  const fx = setup();
  const attached = await fx.ops.run('group.attach', owner, 'alpha', {}, { relayId: OTHER, groupId: 'grp-b' });
  assert.equal(attached.status, 200, JSON.stringify(attached.body));
  assert.equal(attached.body.ok, true);
  assert.deepEqual(fx.rows(), [{ relay_id: OTHER, group_id: 'grp-b' }]);
  const { id } = fx.project().project;
  assert.deepEqual(fx.sent, [{ relayId: OTHER, args: { projectId: id, groupId: 'grp-b', attached: true, projectKey: 'alpha', projectName: 'Alpha', seq: fx.lastSeq() }, opts: undefined }]);

  const again = await fx.ops.run('group.attach', owner, 'alpha', {}, { relayId: OTHER, groupId: 'grp-b' });
  assert.equal(again.body.unchanged, true);
  assert.equal(fx.sent.length, 1, 'unchanged: not told');

  const detached = await fx.ops.run('group.detach', owner, 'alpha', { groupId: 'grp-b', relayId: OTHER });
  assert.equal(detached.status, 200);
  assert.deepEqual(fx.rows(), []);
  assert.deepEqual(fx.sent.at(-1).args, { projectId: id, groupId: 'grp-b', attached: false, projectKey: 'alpha', projectName: 'Alpha', seq: fx.lastSeq() });
  assert.ok(fx.sent.at(-1).args.seq > fx.sent[0].args.seq);
  const twice = await fx.ops.run('group.detach', owner, 'alpha', { groupId: 'grp-b', relayId: OTHER });
  assert.equal(twice.body.unchanged, true);
  assert.equal(fx.sent.length, 2);
  assert.equal(fx.b.checks.length, 2, 'detach never asks relay B');
});

test('this relay\'s own group: checked here, nobody told', async () => {
  const fx = setup();
  const own = await fx.ops.run('group.attach', owner, 'alpha', {}, { groupId: 'grp-1' });
  assert.equal(own.status, 200);
  const named = await fx.ops.run('group.detach', owner, 'alpha', { groupId: 'grp-1', relayId: SELF });
  assert.equal(named.status, 200);
  const missing = await fx.ops.run('group.attach', owner, 'alpha', {}, { groupId: 'grp-nowhere', relayId: SELF });
  assert.equal(missing.status, 404);
  assert.deepEqual(fx.sent, []);
  assert.deepEqual(fx.b.checks, []);
});

test('a refusal from relay B is never stored: the resend under the same write id attaches once B is back', async () => {
  const fx = setup({ now: { lastStatus: 'offline', relayId: OTHER, lastSeenAt: SEEN } });
  const history = fx.lastSeq();
  const refused = await fx.ops.run('group.attach', viaB, 'alpha', {}, { relayId: OTHER, groupId: 'grp-b' }, { writeId: wid('a1') });
  assert.equal(refused.status, 503);
  assert.equal(refused.body.code, CODES.offline);
  assert.deepEqual(fx.stored(), []);
  assert.deepEqual(fx.rows(), []);
  assert.equal(fx.lastSeq(), history);
  assert.deepEqual(fx.sent, []);

  fx.b.state.now = { lastStatus: 'online', relayId: OTHER, projectsLevel: PROJECTS_WITH_GROUP_LINKS };
  const resent = await fx.ops.run('group.attach', viaB, 'alpha', {}, { relayId: OTHER, groupId: 'grp-b' }, { writeId: wid('a1') });
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.deepEqual(fx.stored(), [wid('a1')]);
  assert.deepEqual(fx.rows(), [{ relay_id: OTHER, group_id: 'grp-b' }]);
  assert.equal(fx.sent.length, 1);
});

test('a write id seen before answers its stored attach before relay B is asked again', async () => {
  const fx = setup();
  const first = await fx.ops.run('group.attach', viaB, 'alpha', {}, { relayId: OTHER, groupId: 'grp-b' }, { writeId: wid('a2') });
  assert.equal(first.status, 200);
  assert.equal(fx.b.checks.length, 1);
  fx.b.state.now = { lastStatus: 'offline', relayId: OTHER };
  fx.b.state.groups = [];
  const replay = await fx.ops.run('group.attach', viaB, 'alpha', {}, { relayId: OTHER, groupId: 'grp-b' }, { writeId: wid('a2') });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.ok, true);
  assert.equal(fx.b.checks.length, 1, 'not asked again');
  assert.equal(fx.sent.length, 1, 'not told again');
});

test('detach takes a row of a relay no longer paired, or of a relay id from before a reinstall, and asks nobody', async () => {
  const fx = setup({ entry: null });
  const { id } = fx.project().project;
  for (const relayId of ['relay-gone-instance', 'relay-b-old-instance']) {
    fx.db.prepare(`INSERT INTO project_groups (project_id, relay_id, group_id, added_by_json, added_at) VALUES (?, ?, 'grp-x', '{}', ?)`).run(id, relayId, SEEN);
  }
  for (const relayId of ['relay-gone-instance', 'relay-b-old-instance']) {
    const out = await fx.ops.run('group.detach', viaB, 'alpha', { groupId: 'grp-x', relayId }, {}, { writeId: wid(`d-${relayId}`) });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.notEqual(out.body.unchanged, true);
  }
  assert.deepEqual(fx.rows(), []);
  assert.deepEqual(fx.b.checks, []);
  assert.deepEqual(fx.b.reads, []);
  // The sender drops a notice to a relay that is not paired; it is still handed over.
  assert.deepEqual(fx.sent.map((row) => row.relayId), ['relay-gone-instance', 'relay-b-old-instance']);
});

test('a project deleted here: each other relay\'s group told attached false, reason deleted, at a seq past every one it had', async () => {
  const fx = setup();
  assert.equal((await fx.ops.run('group.attach', owner, 'alpha', {}, { relayId: OTHER, groupId: 'grp-b' })).status, 200);
  assert.equal((await fx.ops.run('group.attach', owner, 'alpha', {}, { groupId: 'grp-1' })).status, 200);
  const { id } = fx.project().project;
  const before = fx.lastSeq();
  fx.sent.length = 0;
  fx.service.deleteProject(owner, 'alpha', { confirm: true });
  assert.deepEqual(fx.rows(), []);
  assert.equal(fx.sent.length, 1, 'this relay\'s own group: nobody told');
  const [told] = fx.sent;
  assert.equal(told.relayId, OTHER);
  assert.equal(told.args.seq > before, true);
  assert.deepEqual(told.args, { projectId: id, groupId: 'grp-b', attached: false, reason: 'deleted', projectKey: 'alpha', seq: told.args.seq });
});

test('the notices never throw: no sender, no database, a sender that fails', async () => {
  const none = createGroupLinkNotices({ parts: { selfRelayId: () => SELF, database: () => null, groupLinks: () => ({ sender: () => null }) }, logger: quiet });
  assert.equal(none.changed('alpha', { relayId: OTHER, groupId: 'g' }, true), false);
  assert.equal(none.deleted({ projectId: 'p', groups: [{ relay_id: OTHER, group_id: 'g' }] }), 0);
  const fx = setup();
  const failing = createGroupLinkNotices({
    parts: { ...fx.parts, groupLinks: () => ({ sender: () => ({ send: () => Promise.reject(new Error('gone')) }) }) },
    logger: quiet,
  });
  assert.equal(fx.service.attachGroup(owner, 'alpha', { relayId: OTHER, groupId: 'grp-b' }).unchanged, undefined);
  assert.equal(failing.changed('alpha', { relayId: OTHER, groupId: 'grp-b' }, true), true);
  assert.equal(failing.changed('alpha', { relayId: SELF, groupId: 'grp-1' }, true), false);
  await new Promise((resolve) => setImmediate(resolve));
});

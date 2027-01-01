import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PROJECT_ERRORS as E, ProjectError } from './project-service.mjs';
import { createProjectParts } from './project-tool.mjs';
import { createProjectOwnerOps } from './project-owner-ops.mjs';

// The owner's page writes as ops (project-owner-ops.mjs): the stored answer
// of an owner-path write id, its one transaction with the write, and the
// notices that only go out once it committed. The routes' own answers stay
// pinned by project-routes.owner-edits / .reopen / .move-slice / .order.

const SELF = 'relay-a-instance';
const VIEWER = 'relay-b-instance';
const PAIRED = { id: 'r-b', relayId: VIEWER, name: 'relay B', url: 'https://relay-b.example.test', lastStatus: 'online' };
const AT = '2026-12-01T08:00:00.000Z';
const quiet = { log() {}, warn() {} };

const owner = { kind: 'person' };
// The owner on relay B's page.
const viaB = { kind: 'person', viaRelayId: VIEWER, relayName: 'relay B' };
const agent = (conversationId) => ({
  kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights: [],
  lineage: [{ relayId: SELF, conversationId }],
});
const wid = (sent) => `${VIEWER}:owner:${sent}`;
const tick = () => new Promise((resolve) => setImmediate(resolve));

// alpha: m1 with s1 verified (implemented by conv-impl, verified by
// conv-check, proposed by a session of relay B), s2 "owner verifies" and
// implemented, s3 planned; m2 with x1 and x2 planned; a url link; group
// grp-1 on this relay.
function setup({ checkAgain = null, spy = false } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const notices = { here: [], verification: [], paired: [] };
  const relayEvents = {
    recordProjectReopened: (entry) => { notices.here.push(entry); return entry.sessions.map((session) => ({ to: session.conversationId })); },
    recordProjectVerification: (entry) => { notices.verification.push(entry); return 'conv-told'; },
  };
  const parts = createProjectParts({ db, selfRelayId: SELF, relayEvents, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.updateProject(owner, 'alpha', { state: 'active' });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Second' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two', ownerVerifies: true });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's3', title: 'Three' });
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 'x1', title: 'Ex one' });
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 'x2', title: 'Ex two' });
  for (const key of ['s1', 's2']) {
    service.setSliceState(agent('conv-impl'), 'alpha', key, { state: 'in_progress' });
    service.setSliceState(agent('conv-impl'), 'alpha', key, { state: 'implemented' });
  }
  service.setSliceState(agent('conv-check'), 'alpha', 's1', { state: 'verified', checkNote: 'ran the suite' });
  const s1 = db.prepare('SELECT id, verified_json FROM project_slices WHERE key = ?').get('s1');
  const verified = { ...JSON.parse(s1.verified_json), proposedBy: { kind: 'agent', relayId: VIEWER, conversationId: 'conv-b' } };
  db.prepare('UPDATE project_slices SET verified_json = ? WHERE id = ?').run(JSON.stringify(verified), s1.id);
  service.addLink(owner, 'alpha', { kind: 'url', ref: 'https://example.com/notes', title: 'Notes' });

  // Every call the ops make on the service, with its arguments.
  const calls = [];
  const watched = spy ? new Proxy(service, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      return (...args) => { calls.push({ name, args }); return value.apply(target, args); };
    },
  }) : service;
  const checks = [];
  const opsParts = Object.assign(Object.create(null), parts, {
    service: () => watched,
    checkAgain: checkAgain
      ? (...args) => { checks.push(args); return checkAgain(...args); }
      : parts.checkAgain,
  });
  const client = {
    async request(entry, method, path, options) {
      notices.paired.push({ relayId: entry.relayId, method, path, body: options?.body });
      return { told: true };
    },
  };
  const groups = new Set(['grp-1']);
  const ops = createProjectOwnerOps({
    parts: opsParts,
    registry: { list: () => [PAIRED], selfName: () => 'relay A' },
    client,
    relayName: () => 'relay A',
    groupExists: (id) => groups.has(id),
    logger: quiet,
  });
  const read = () => service.readProject('alpha', { historyLimit: 0 });
  const slice = (key) => read().milestones.flatMap((milestone) => milestone.slices).find((row) => row.key === key);
  const milestone = (key) => read().milestones.find((row) => row.key === key);
  const stored = () => db.prepare('SELECT write_id FROM project_write_results ORDER BY write_id').all().map((row) => row.write_id);
  const historyCount = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  const failStore = () => db.exec("CREATE TRIGGER fail_store BEFORE INSERT ON project_write_results BEGIN SELECT RAISE(ABORT, 'store fails'); END;");
  const fixStore = () => db.exec('DROP TRIGGER fail_store');
  return { db, parts, service, ops, notices, calls, checks, groups, read, slice, milestone, stored, historyCount, failStore, fixStore };
}

const withoutReplayed = ({ replayed, ...rest }) => rest;

test('the op table: the page\'s owner writes and the two card answers; an unknown op throws', async () => {
  const fx = setup();
  assert.deepEqual(fx.ops.names().sort(), [
    'group.attach', 'group.detach', 'link.remove',
    'milestone.add', 'milestone.change', 'milestone.close', 'milestone.park', 'milestone.reopen', 'milestone.unpark',
    'milestones.order',
    'release.add', 'release.change', 'release.close', 'release.delete', 'release.members', 'release.notes', 'release.reopen',
    'rule_proposal.answer',
    'slice.add', 'slice.change', 'slice.check_again', 'slice.move', 'slice.reopen', 'slice.verify', 'slice.warning_dismiss', 'slices.order',
    'verification.answer',
  ]);
  assert.equal(fx.ops.has('settings'), false);
  assert.equal(fx.ops.has('toString'), false);
  await assert.rejects(fx.ops.run('toString', owner, 'alpha'), /no owner op toString/);
});

test('without a write id nothing is stored: a refusal is the route\'s body, a resend runs again', async () => {
  const fx = setup();
  const s3 = fx.slice('s3');
  const first = await fx.ops.run('slice.change', owner, 'alpha', { sliceId: 's3' }, { title: 'Three again', version: s3.version });
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  const again = await fx.ops.run('slice.change', owner, 'alpha', { sliceId: 's3' }, { title: 'Three again', version: s3.version });
  assert.equal(again.status, 409);
  assert.equal(again.body.ok, false);
  assert.equal(again.body.code, E.conflict);
  assert.deepEqual(fx.stored(), []);
});

test('a resent slice.change answers the stored edit and state; the slice moves once', async () => {
  const fx = setup();
  const s3 = fx.slice('s3');
  const body = { title: 'Three, sharper', state: 'ready', version: s3.version };
  const first = await fx.ops.run('slice.change', viaB, 'alpha', { sliceId: 's3' }, body, { writeId: wid('w1') });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.state, 'ready');
  assert.equal(first.body.unchanged, undefined);
  const moved = fx.slice('s3');
  assert.deepEqual([moved.title, moved.state], ['Three, sharper', 'ready']);
  const history = fx.historyCount();

  const resent = await fx.ops.run('slice.change', viaB, 'alpha', { sliceId: 's3' }, body, { writeId: wid('w1') });
  assert.equal(resent.status, 200);
  assert.equal(resent.body.replayed, true);
  assert.deepEqual(withoutReplayed(resent.body), first.body, 'the edit and the state, as first answered');
  assert.equal(fx.slice('s3').version, moved.version);
  assert.equal(fx.historyCount(), history);
  assert.deepEqual(fx.stored(), [wid('w1')]);
  // The history says it came from relay B's page.
  const row = fx.service.readHistory('alpha', { limit: 1 }).entries.at(-1);
  assert.equal(row.actor.kind, 'person');
  assert.equal(row.actor.via, VIEWER);
});

test('a resent slice.reopen answers its stored told, not PROJECT_NOT_VERIFIED, and tells nobody twice', async () => {
  const fx = setup();
  const s1 = fx.slice('s1');
  const body = { state: 'in_progress', note: 'The import drops a row.', version: s1.version };
  const first = await fx.ops.run('slice.reopen', viaB, 'alpha', { sliceId: 's1' }, body, { writeId: wid('r1') });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(fx.slice('s1').state, 'in_progress');
  const summary = (told) => told.map(({ relay, conversationId, roles }) => ({ relay, conversationId, roles }));
  assert.deepEqual(summary(first.body.told), [
    { relay: 'this', conversationId: 'conv-impl', roles: ['implemented'] },
    { relay: 'this', conversationId: 'conv-check', roles: ['verified'] },
    { relay: 'paired', conversationId: 'conv-b', roles: ['proposed'] },
  ]);
  assert.deepEqual(first.body.told.map((entry) => entry.outcome), ['told', 'told', 'pending']);
  await tick();
  assert.equal(fx.notices.here.length, 1);
  assert.equal(fx.notices.paired.length, 1);

  const resent = await fx.ops.run('slice.reopen', viaB, 'alpha', { sliceId: 's1' }, body, { writeId: wid('r1') });
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.equal(resent.body.replayed, true);
  assert.equal(resent.body.sliceId, s1.id);
  // The stored told is the one planned in the write: every session pending.
  assert.deepEqual(summary(resent.body.told), summary(first.body.told));
  assert.deepEqual(resent.body.told.map((entry) => entry.outcome), ['pending', 'pending', 'pending']);
  await tick();
  assert.equal(fx.notices.here.length, 1);
  assert.equal(fx.notices.paired.length, 1);
});

test('a resent slices.order answers the stored order though the milestone closed since', async () => {
  const fx = setup();
  const m2 = fx.milestone('m2');
  const order = [...m2.slices].reverse().map((row) => row.id);
  const first = await fx.ops.run('slices.order', viaB, 'alpha', { milestoneId: 'm2' }, { order, version: m2.version }, { writeId: wid('o1') });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  for (const key of ['x1', 'x2']) fx.service.setSliceState(owner, 'alpha', key, { state: 'dropped', note: 'not needed' });
  fx.service.closeMilestone(owner, 'alpha', 'm2', { version: fx.milestone('m2').version });
  assert.equal(fx.milestone('m2').state, 'closed');

  const resent = await fx.ops.run('slices.order', viaB, 'alpha', { milestoneId: 'm2' }, { order, version: m2.version }, { writeId: wid('o1') });
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.deepEqual(withoutReplayed(resent.body), first.body);
  // A new write id on the closed milestone is refused, and that refusal is stored.
  const fresh = await fx.ops.run('slices.order', viaB, 'alpha', { milestoneId: 'm2' }, { order, version: fx.milestone('m2').version }, { writeId: wid('o2') });
  assert.equal(fresh.status, 409);
  assert.equal(fresh.body.code, E.milestoneClosed);
  assert.deepEqual(fx.stored(), [wid('o1'), wid('o2')]);
});

test('a resent verification.answer answers the stored verify, not PROJECT_ALREADY_DECIDED, and tells the session once', async () => {
  const fx = setup();
  const asked = fx.service.setSliceState(agent('conv-ask'), 'alpha', 's2', { state: 'verified', checkNote: 'looks right' });
  const version = fx.slice('s2').version;
  const params = { verificationId: asked.verificationId };
  const body = { decision: 'verify', version };
  const first = await fx.ops.run('verification.answer', viaB, fx.read().project.id, params, body, { writeId: wid('v1') });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(fx.slice('s2').state, 'verified');
  assert.equal(fx.notices.verification.length, 1);

  const resent = await fx.ops.run('verification.answer', viaB, fx.read().project.id, params, body, { writeId: wid('v1') });
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.deepEqual(withoutReplayed(resent.body), first.body);
  assert.equal(fx.notices.verification.length, 1);
  // Without a write id the second answer is the card's own 409.
  const plain = await fx.ops.run('verification.answer', owner, 'alpha', params, body);
  assert.equal(plain.status, 409);
  assert.equal(plain.body.alreadyDecided, true);
});

test('slice.check_again: a definitive answer is stored (no second check); a pending one asks again', async () => {
  let result = 'ok';
  const fx = setup({ checkAgain: async (_actor, projectId, sliceId) => ({ projectId, sliceId, result, checkedAt: AT }) });
  const first = await fx.ops.run('slice.check_again', viaB, 'alpha', { sliceId: 's1' }, {}, { writeId: wid('c1') });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body, { ok: true, projectId: fx.read().project.id, sliceId: fx.slice('s1').id, result: 'ok', checkedAt: AT });
  const resent = await fx.ops.run('slice.check_again', viaB, 'alpha', { sliceId: 's1' }, {}, { writeId: wid('c1') });
  assert.deepEqual(resent.body, { ...first.body, replayed: true });
  assert.equal(fx.checks.length, 1);
  assert.equal(fx.checks[0][0].viaRelayId, VIEWER, 'the check runs as the owner from relay B');

  result = 'pending';
  await fx.ops.run('slice.check_again', viaB, 'alpha', { sliceId: 's1' }, {}, { writeId: wid('c2') });
  const again = await fx.ops.run('slice.check_again', viaB, 'alpha', { sliceId: 's1' }, {}, { writeId: wid('c2') });
  assert.equal(again.body.replayed, undefined);
  assert.equal(fx.checks.length, 3);
  assert.deepEqual(fx.stored(), [wid('c1')]);
});

test('a resent group.attach answers the stored attach though the group is gone since', async () => {
  const fx = setup();
  const first = await fx.ops.run('group.attach', viaB, 'alpha', {}, { groupId: 'grp-1' }, { writeId: wid('g1') });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  fx.groups.delete('grp-1');
  const resent = await fx.ops.run('group.attach', viaB, 'alpha', {}, { groupId: 'grp-1' }, { writeId: wid('g1') });
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.deepEqual(withoutReplayed(resent.body), first.body);
  const fresh = await fx.ops.run('group.attach', viaB, 'alpha', {}, { groupId: 'grp-1' }, { writeId: wid('g2') });
  assert.equal(fresh.status, 404);
});

test('a resent link.remove answers the stored success, not 404', async () => {
  const fx = setup();
  const [link] = fx.read().links;
  const first = await fx.ops.run('link.remove', viaB, 'alpha', { linkId: String(link.id) }, {}, { writeId: wid('l1') });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(fx.read().links, []);
  const resent = await fx.ops.run('link.remove', viaB, 'alpha', { linkId: String(link.id) }, {}, { writeId: wid('l1') });
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.deepEqual(withoutReplayed(resent.body), first.body);
  const plain = await fx.ops.run('link.remove', owner, 'alpha', { linkId: String(link.id) });
  assert.equal(plain.status, 404);
  assert.equal(plain.body.code, E.linkNotFound);
});

test('a project sent by key and resent by id (and the reverse) finds the same stored answer', async () => {
  const fx = setup();
  const projectId = fx.read().project.id;
  const add = (ref, sent, key) => fx.ops.run('milestone.add', viaB, ref, {}, { key, title: key, version: fx.read().project.version }, { writeId: wid(sent) });
  const byKey = await add('alpha', 'k1', 'm3');
  assert.equal(byKey.status, 200, JSON.stringify(byKey.body));
  const byId = await add(projectId, 'k1', 'm3');
  assert.equal(byId.body.replayed, true);
  assert.deepEqual(withoutReplayed(byId.body), byKey.body);

  const firstById = await add(projectId, 'k2', 'm4');
  assert.equal(firstById.status, 200, JSON.stringify(firstById.body));
  const thenByKey = await add('alpha', 'k2', 'm4');
  assert.deepEqual(withoutReplayed(thenByKey.body), firstById.body);
  assert.deepEqual(fx.read().milestones.map((row) => row.key), ['m1', 'm2', 'm3', 'm4']);
});

test('a concurrent resend shares the first run', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fx = setup({ checkAgain: async (_actor, projectId, sliceId) => { await gate; return { projectId, sliceId, result: 'ok', checkedAt: AT }; } });
  const one = fx.ops.run('slice.check_again', viaB, 'alpha', { sliceId: 's1' }, {}, { writeId: wid('cc') });
  const two = fx.ops.run('slice.check_again', viaB, 'alpha', { sliceId: 's1' }, {}, { writeId: wid('cc') });
  release();
  const [a, b] = await Promise.all([one, two]);
  assert.deepEqual(a, b);
  assert.equal(a.status, 200);
  assert.equal(fx.checks.length, 1);

  // A synchronous op too: one write, one stored row.
  const s3 = fx.slice('s3');
  const body = { title: 'Three in parallel', version: s3.version };
  const [c, d] = await Promise.all([
    fx.ops.run('slice.change', viaB, 'alpha', { sliceId: 's3' }, body, { writeId: wid('sc') }),
    fx.ops.run('slice.change', viaB, 'alpha', { sliceId: 's3' }, body, { writeId: wid('sc') }),
  ]);
  assert.deepEqual(c, d);
  assert.equal(c.status, 200, JSON.stringify(c.body));
  assert.equal(fx.slice('s3').version, s3.version + 1);
});

test('the service gets no write id: the op calls carry the owner\'s change only', async () => {
  const fx = setup({ spy: true });
  const s3 = fx.slice('s3');
  const sent = 'spy-write-id';
  await fx.ops.run('slice.change', viaB, 'alpha', { sliceId: 's3' }, { title: 'Spied', state: 'ready', version: s3.version }, { writeId: wid(sent) });
  const [link] = fx.read().links;
  await fx.ops.run('link.remove', viaB, 'alpha', { linkId: String(link.id) }, {}, { writeId: wid(`${sent}-2`) });
  const opCalls = fx.calls.filter((call) => !['ownerWrite', 'ownerReplay', 'ownerStore', 'readProject'].includes(call.name));
  assert.deepEqual(opCalls.map((call) => call.name), ['transact', 'editSlice', 'setSliceState', 'removeLink']);
  for (const call of opCalls) assert.equal(JSON.stringify(call.args ?? null).includes(sent), false, `${call.name} has no write id`);
  assert.deepEqual(fx.calls.filter((call) => call.name === 'ownerWrite').map((call) => call.args[1]), [wid(sent), wid(`${sent}-2`)]);
});

test('apply and store are one transaction: a store that throws keeps nothing applied and sends no notices', async () => {
  const fx = setup();
  fx.failStore();
  const history = fx.historyCount();

  // slice.change
  const s3 = fx.slice('s3');
  await assert.rejects(fx.ops.run('slice.change', viaB, 'alpha', { sliceId: 's3' }, { title: 'Lost', state: 'ready', version: s3.version }, { writeId: wid('f1') }), /store fails/);
  assert.deepEqual(fx.slice('s3'), s3);

  // slice.reopen: neither this relay's sessions nor relay B's are told.
  const s1 = fx.slice('s1');
  await assert.rejects(fx.ops.run('slice.reopen', viaB, 'alpha', { sliceId: 's1' }, { state: 'in_progress', note: 'again', version: s1.version }, { writeId: wid('f2') }), /store fails/);
  assert.equal(fx.slice('s1').state, 'verified');

  // verification.answer: the asking session is not told.
  const asked = fx.service.setSliceState(agent('conv-ask'), 'alpha', 's2', { state: 'verified', checkNote: 'looks right' });
  const afterAsk = fx.historyCount();
  await assert.rejects(fx.ops.run('verification.answer', viaB, 'alpha', { verificationId: asked.verificationId }, { decision: 'verify', version: fx.slice('s2').version }, { writeId: wid('f3') }), /store fails/);
  assert.equal(fx.slice('s2').state, 'implemented');
  await tick();
  assert.deepEqual(fx.notices, { here: [], verification: [], paired: [] });
  assert.equal(fx.historyCount(), afterAsk);
  assert.equal(afterAsk, history + 1, 'only the agent\'s ask is in the history');
  assert.deepEqual(fx.stored(), []);

  // Once the store works, the same write id runs it: nothing was stored before.
  fx.fixStore();
  const retried = await fx.ops.run('slice.reopen', viaB, 'alpha', { sliceId: 's1' }, { state: 'in_progress', note: 'again', version: s1.version }, { writeId: wid('f2') });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.replayed, undefined);
  await tick();
  assert.equal(fx.notices.here.length, 1);
  assert.equal(fx.notices.paired.length, 1);
});

test('refusals that say where the project is are not stored: the resend lands later', async () => {
  const fx = setup();
  // Not found: no project to store under.
  const missing = await fx.ops.run('milestone.add', viaB, 'nowhere', {}, { key: 'm9', title: 'Nine', version: 1 }, { writeId: wid('n1') });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, E.notFound);

  // Moving: refused inside the write, not stored; the resend applies.
  const projectId = fx.read().project.id;
  fx.db.prepare('UPDATE projects SET moving_at = ? WHERE id = ?').run(AT, projectId);
  const s3 = fx.slice('s3');
  const body = { title: 'After the move', version: s3.version };
  const busy = await fx.ops.run('slice.change', viaB, 'alpha', { sliceId: 's3' }, body, { writeId: wid('n2') });
  assert.equal(busy.body.code, E.moving, JSON.stringify(busy.body));
  assert.deepEqual(fx.stored(), []);
  fx.db.prepare('UPDATE projects SET moving_at = NULL WHERE id = ?').run(projectId);
  const landed = await fx.ops.run('slice.change', viaB, 'alpha', { sliceId: 's3' }, body, { writeId: wid('n2') });
  assert.equal(landed.status, 200, JSON.stringify(landed.body));
  assert.equal(landed.body.replayed, undefined);

  // An async op's location refusal is not stored either.
  let moving = true;
  const fy = setup({
    checkAgain: async (_actor, id, sliceId) => {
      if (moving) throw new ProjectError(E.moving, 'the project is moving to another relay; try again later', { projectId: id });
      return { projectId: id, sliceId, result: 'ok', checkedAt: AT };
    },
  });
  const refused = await fy.ops.run('slice.check_again', viaB, 'alpha', { sliceId: 's1' }, {}, { writeId: wid('n3') });
  assert.equal(refused.body.code, E.moving);
  assert.deepEqual(fy.stored(), []);
  moving = false;
  const checked = await fy.ops.run('slice.check_again', viaB, 'alpha', { sliceId: 's1' }, {}, { writeId: wid('n3') });
  assert.equal(checked.body.result, 'ok');

  // Deleted: the project's rows are gone, the resend says so again.
  fx.service.deleteProject(owner, 'alpha', { confirm: true });
  const gone = await fx.ops.run('milestone.add', viaB, projectId, {}, { key: 'm9', title: 'Nine', version: 1 }, { writeId: wid('n4') });
  assert.equal(gone.body.code, E.deleted);
  assert.deepEqual(fx.stored(), []);
});

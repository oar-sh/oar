import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PROJECT_ERRORS as E } from '../services/project-service.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { agentPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { RELEASE_ERRORS } from '../services/project-release-groups.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// The owner's release groups on the project page: POST/PATCH/DELETE
// /api/projects/:projectId/releases[/:releaseId[/members|close|reopen|notes]].

const SELF = 'instance-bench';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const COMMIT = 'c'.repeat(40);
const MERGED = JSON.stringify({ commit: 'a'.repeat(40), branch: 'main', at: '2026-12-01T09:00:00Z', by: { kind: 'relay' }, check: { result: 'ok', checkedAt: '2026-12-01T09:00:00Z', relayId: SELF } });

// orchard: m1 (s1, s2), m2 (t1).
function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'orchard', name: 'Orchard' });
  for (const [key, title] of [['m1', 'Rows'], ['m2', 'Gates']]) service.addMilestone(owner, 'orchard', { key, title });
  for (const key of ['s1', 's2']) service.addSlice(owner, 'orchard', { milestone: 'm1', key, title: `Slice ${key}` });
  service.addSlice(owner, 'orchard', { milestone: 'm2', key: 't1', title: 'Gate one' });
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  registerProjectRoutes(app, {
    auth: (_req, _res, next) => next(),
    db,
    parts,
    conversationGroups: null,
    remoteRelayRegistry: { selfName: () => 'bench-relay', list: () => [PAIRED] },
    remoteRelayClient: { async request() { throw new Error('no paired relay in this test'); } },
    remoteRelayInbound: { listRelays: () => [PAIRED], selfNames: () => ['bench-relay'], inboundEnabled: () => true },
    logger: quiet,
  });
  async function call(method, path, { body = {}, params = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers: {}, params: { projectId: 'orchard', ...params }, query: {} }, principal), res);
    return captured;
  }
  const read = () => service.readProject('orchard', { historyLimit: 0 });
  const group = (key) => read().releaseGroups.find((row) => row.key === key);
  const merge = (key) => db.prepare(`UPDATE project_slices SET merged_json = ?, state = 'implemented' WHERE key = ?`).run(MERGED, key);
  return { db, service, call, read, group, merge };
}

const R = '/api/projects/:projectId/releases';
const G = `${R}/:releaseId`;

test('the owner does the whole release from the page: add, rename, fill, close refused then closed, notes, reopen, delete', async () => {
  const fx = boot();
  const added = await fx.call('POST', R, { body: { key: '1.4.0', goal: 'The gate release', version: fx.read().project.version } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.ok, true);
  const id = added.body.releaseGroupId;
  assert.match(id, /^rel_/);
  assert.equal(fx.group('1.4.0').title, '1.4.0');

  const renamed = await fx.call('PATCH', G, { params: { releaseId: id }, body: { title: 'Gates', version: fx.group('1.4.0').version } });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(fx.group('1.4.0').title, 'Gates');

  const filled = await fx.call('POST', `${G}/members`, { params: { releaseId: id }, body: { add: { milestones: ['m1'], slices: ['t1'] }, version: fx.group('1.4.0').version } });
  assert.equal(filled.status, 200, JSON.stringify(filled.body));
  assert.equal(filled.body.slices, 3);
  assert.deepEqual(fx.read().milestones.flatMap((m) => m.slices).map((s) => s.releaseGroupId), [id, id, id]);

  fx.merge('s1');
  fx.merge('t1');
  const refused = await fx.call('POST', `${G}/close`, { params: { releaseId: id }, body: { commit: COMMIT, version: fx.group('1.4.0').version } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.ok, false);
  assert.equal(refused.body.code, RELEASE_ERRORS.notDone);
  assert.deepEqual(refused.body.details.open.map((row) => row.key), ['s2']);
  assert.match(refused.body.error, /s2 \(planned, not merged\)/);

  fx.service.setSliceState(owner, 'orchard', 's2', { state: 'dropped', note: 'later' });
  const closed = await fx.call('POST', `${G}/close`, { params: { releaseId: id }, body: { commit: COMMIT, tag: 'v1.4.0', version: fx.group('1.4.0').version } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.state, 'released');
  assert.deepEqual([closed.body.release.releaseVersion, closed.body.release.commit, closed.body.release.tag], ['1.4.0', COMMIT, 'v1.4.0']);
  assert.deepEqual(closed.body.release.shipped.map((row) => row.key), ['s1', 't1']);
  assert.deepEqual(closed.body.release.dropped.map((row) => row.key), ['s2']);
  assert.equal(closed.body.release.notes, '## 1.4.0\n\n### Rows\n- Slice s1 (s1)\n\n### Gates\n- Gate one (t1)');

  const notes = await fx.call('PATCH', `${G}/notes`, { params: { releaseId: id }, body: { notes: '## 1.4.0\n\nGates open.', version: fx.group('1.4.0').version } });
  assert.equal(notes.status, 200, JSON.stringify(notes.body));
  assert.equal(fx.group('1.4.0').release.notes, '## 1.4.0\n\nGates open.');

  const deleteReleased = await fx.call('DELETE', G, { params: { releaseId: id }, body: { version: fx.group('1.4.0').version } });
  assert.equal(deleteReleased.status, 409);
  assert.equal(deleteReleased.body.code, RELEASE_ERRORS.closed);

  const reopened = await fx.call('POST', `${G}/reopen`, { params: { releaseId: id }, body: { version: fx.group('1.4.0').version } });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.equal(fx.group('1.4.0').state, 'open');

  const deleted = await fx.call('DELETE', G, { params: { releaseId: id }, body: {} });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(fx.read().releaseGroups.length, 0);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM project_release_members').get().n, 0);
});

test('the bodies are checked: versions are numbers, members lists of text, a change names something; a stale version is a conflict', async () => {
  const fx = boot();
  const noVersion = await fx.call('POST', R, { body: { key: 'r1' } });
  assert.equal(noVersion.status, 400);
  assert.equal(noVersion.body.code, E.invalid);
  assert.equal(noVersion.body.details.field, 'version');
  const { releaseGroupId: id } = (await fx.call('POST', R, { body: { key: 'r1', version: fx.read().project.version } })).body;
  const v = () => fx.group('r1').version;

  const nothing = await fx.call('PATCH', G, { params: { releaseId: id }, body: { version: v() } });
  assert.equal(nothing.status, 400);
  const badList = await fx.call('POST', `${G}/members`, { params: { releaseId: id }, body: { add: { slices: 's1' }, version: v() } });
  assert.equal(badList.status, 400);
  assert.equal(badList.body.details.field, 'add.slices');
  const badPart = await fx.call('POST', `${G}/members`, { params: { releaseId: id }, body: { add: ['s1'], version: v() } });
  assert.equal(badPart.status, 400);
  const noCommit = await fx.call('POST', `${G}/close`, { params: { releaseId: id }, body: { version: v() } });
  assert.equal(noCommit.status, 400);
  assert.equal(noCommit.body.details.field, 'commit');
  const badTag = await fx.call('POST', `${G}/close`, { params: { releaseId: id }, body: { commit: COMMIT, tag: 'bad tag', version: v() } });
  assert.equal(badTag.status, 400);
  assert.equal(badTag.body.details.field, 'tag');

  const stale = await fx.call('PATCH', G, { params: { releaseId: id }, body: { title: 'New', version: v() + 5 } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, E.conflict);
  const missing = await fx.call('PATCH', G, { params: { releaseId: 'rel_nothere' }, body: { title: 'New', version: 1 } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, RELEASE_ERRORS.notFound);
});

test('an empty group closes from the page (the owner\'s safe default), and only the owner reopens', async () => {
  const fx = boot();
  const { releaseGroupId: id } = (await fx.call('POST', R, { body: { key: 'empty', version: fx.read().project.version } })).body;
  const closed = await fx.call('POST', `${G}/close`, { params: { releaseId: id }, body: { commit: COMMIT, releaseVersion: '0.0.1', version: fx.group('empty').version } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.release.releaseVersion, '0.0.1');
  assert.equal(closed.body.release.notes, '## 0.0.1\n\nNothing merged yet.');
  // An agent's call on the page routes refuses (the routes are the person's).
  const agent = agentPrincipal('c-a');
  const byAgent = await fx.call('POST', `${G}/reopen`, { params: { releaseId: id }, body: { version: fx.group('empty').version }, principal: agent });
  assert.notEqual(byAgent.status, 200);
  assert.equal(fx.group('empty').state, 'released');
});

test('the page read (GET /api/projects/:projectId) carries the release groups, open and released, and each slice in one its releaseGroupId', async () => {
  const fx = boot();
  const { releaseGroupId: id } = fx.service.addReleaseGroup(owner, 'orchard', { key: '2.0.0', title: 'Gates release' });
  fx.service.setReleaseMembers(owner, 'orchard', id, { add: { milestones: ['m2'], slices: ['s1'] } });
  const { releaseGroupId: shippedId } = fx.service.addReleaseGroup(owner, 'orchard', { key: '1.9.0', title: 'Earlier' });
  fx.service.closeRelease(owner, 'orchard', shippedId, { commit: COMMIT, tag: 'v1.9.0' });
  const page = await fx.call('GET', '/api/projects/:projectId');
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.deepEqual(page.body.releaseGroups.map((g) => [g.id, g.key, g.title, g.state]), [[id, '2.0.0', 'Gates release', 'open'], [shippedId, '1.9.0', 'Earlier', 'released']]);
  const [group, shipped] = page.body.releaseGroups;
  assert.equal(group.release, null);
  assert.deepEqual([shipped.release.releaseVersion, shipped.release.commit, shipped.release.tag], ['1.9.0', COMMIT, 'v1.9.0']);
  const m2 = page.body.milestones.find((m) => m.key === 'm2');
  const slices = page.body.milestones.flatMap((m) => m.slices);
  assert.deepEqual(group.milestones, [m2.id]);
  assert.deepEqual(group.slices, [slices.find((s) => s.key === 's1').id]);
  assert.deepEqual(slices.map((s) => [s.key, s.releaseGroupId ?? null]), [['s1', id], ['s2', null], ['t1', id]]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { routePolicyFor, ROUTE_ACCESS } from '../../shared/relay-route-policy.mjs';
import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from '../services/pipeline-service.mjs';
import { agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { PIPELINE_ROUTE_PATHS, registerPipelineRoutes } from './pipeline-routes.mjs';
import { PIPELINE_ORGANIZER_ROUTE_PATHS as P } from './pipeline-organizer-routes.mjs';

// The organizer's routes and the pause switch route over the real service:
// the owner's alone, never an agent's or a paired relay's.

const lines = (...parts) => parts.join('\n');
const TEXT = lines('---', 'pipeline: demo', 'title: Demo', 'use: nightly, with a ticket id', 'controls:', '  window:', '    type: switch', '---', '');
const ORG_ROUTES = [`POST ${P.pipeline}`, `POST ${P.order}`, `POST ${P.quick}`, `GET ${P.settings}`, `POST ${P.settings}`, `POST ${P.agentChange}`, `POST ${P.groups}`, `POST ${PIPELINE_ROUTE_PATHS.pause}`];

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const service = createPipelineService({ db, selfRelayId: 'relay-a', randomId: (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`, logger: { warn() {} } });
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  registerPipelineRoutes(app, { auth: (_req, _res, next) => next(), service: () => service, logger: { warn() {} } });
  async function call(method, path, { body = {}, params = {}, query = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers: {}, params, query }, principal), res);
    return captured;
  }
  service.create({ kind: 'person' }, { text: TEXT });
  return { db, service, routes, call, pipelineId: service.read('demo').id };
}

test('the eight routes are registered, listed in the route policy and refused to agents and peers', () => {
  const { routes } = setup();
  for (const key of ORG_ROUTES) {
    assert.ok(routes.has(key), key);
    const [method, path] = key.split(' ');
    const policy = routePolicyFor(method, path);
    assert.equal(policy.listed, true, `${key} is listed`);
    assert.equal(policy.agent, ROUTE_ACCESS.deny, `${key}: agents denied`);
    assert.equal(policy.peer, ROUTE_ACCESS.deny, `${key}: peers denied`);
  }
  assert.equal([...routes.keys()].filter((key) => key.includes('/api/pipeline-organizer/')).length, 7);
});

test('an agent token and a paired relay are refused on all eight; nothing changes', async () => {
  const { call, service, pipelineId } = setup();
  const bodies = {
    [P.pipeline]: { tags: ['x'], pinned: true },
    [P.order]: { pins: [] },
    [P.quick]: { add: { pipelineId, kind: 'pause' } },
    [P.settings]: { sort: 'last_run' },
    [P.groups]: { create: { name: 'Mine' } },
    [P.agentChange]: { answer: 'undo' },
    [PIPELINE_ROUTE_PATHS.pause]: { on: true },
  };
  for (const key of ORG_ROUTES) {
    const [method, path] = key.split(' ');
    for (const principal of [agentPrincipal('conv-1'), peerPrincipal({ id: 'r-b', relayId: 'relay-b', name: 'b' })]) {
      const answer = await call(method, path, { params: { pipelineId: 'demo', changeId: 'pc_1' }, body: method === 'POST' ? bodies[path] : {}, principal });
      assert.equal(answer.status, 403, `${key} refused for ${principal.kind}`);
      assert.equal(answer.body.code, CODES.forbidden);
    }
  }
  const overview = service.organizerOverview();
  assert.deepEqual([overview.quick, overview.sort, overview.tagCounts, overview.groups], [[], 'name', {}, []]);
  assert.deepEqual(service.list()[0].org, { pinned: null, tags: [] });
  assert.equal(service.read('demo').paused, false);
});

test('the list carries org, attention and organizer; with ?deleted=1 none of them', async () => {
  const { call, pipelineId } = setup();
  await call('POST', P.pipeline, { params: { pipelineId: 'demo' }, body: { tags: ['Night Build'], pinned: true } });
  await call('POST', P.quick, { body: { add: { pipelineId, kind: 'control', controlKey: 'window' } } });
  await call('POST', P.settings, { body: { sort: 'last_change' } });
  const list = await call('GET', PIPELINE_ROUTE_PATHS.list);
  assert.equal(list.status, 200);
  const [row] = list.body.pipelines;
  assert.deepEqual(row.org, { pinned: 0, tags: ['night-build'] });
  assert.deepEqual(row.attention, []);
  assert.equal(row.use, 'nightly, with a ticket id');
  assert.deepEqual(list.body.organizer, { quick: [{ id: 'pq_0002', pipelineId, kind: 'control', controlKey: 'window' }], sort: 'last_change', tagCounts: { 'night-build': 1 }, groups: [], agentsMayOrganize: false, families: [] });
  const deleted = await call('GET', PIPELINE_ROUTE_PATHS.list, { query: { deleted: '1' } });
  assert.equal(deleted.body.organizer, undefined);
  assert.equal(deleted.body.pipelines[0].org, undefined);
  assert.equal(deleted.body.pipelines[0].attention, undefined);
});

test('refusals: a stale order, an undeclared control key, a deleted pipeline, a bad sort', async () => {
  const { call, service, pipelineId } = setup();
  await call('POST', P.pipeline, { params: { pipelineId: 'demo' }, body: { pinned: true } });
  const stale = await call('POST', P.order, { body: { pins: [] } });
  assert.deepEqual([stale.status, stale.body.code], [409, 'PIPELINE_ORG_STALE']);
  assert.equal((await call('POST', P.order, { body: { pins: [pipelineId] } })).status, 200);
  const undeclared = await call('POST', P.quick, { body: { add: { pipelineId, kind: 'control', controlKey: 'nobody' } } });
  assert.deepEqual([undeclared.status, undeclared.body.code, undeclared.body.details.field], [400, 'PIPELINE_ORG_INVALID', 'controlKey']);
  assert.deepEqual(service.organizerOverview().quick, []);
  const sort = await call('POST', P.settings, { body: { sort: 'size' } });
  assert.deepEqual([sort.status, sort.body.code], [400, 'PIPELINE_ORG_INVALID']);
  service.remove({ kind: 'person' }, 'demo', { version: 1 });
  const gone = await call('POST', P.pipeline, { params: { pipelineId }, body: { tags: ['x'] } });
  assert.deepEqual([gone.status, gone.body.code], [410, 'PIPELINE_DELETED']);
  const none = await call('POST', P.pipeline, { params: { pipelineId: 'nope' }, body: { tags: ['x'] } });
  assert.deepEqual([none.status, none.body.code], [404, 'PIPELINE_NOT_FOUND']);
});

test('the pause route: no revision; off refused while the file pauses', async () => {
  const { call, service } = setup();
  const on = await call('POST', PIPELINE_ROUTE_PATHS.pause, { params: { pipelineId: 'demo' }, body: { on: true } });
  assert.deepEqual([on.status, on.body.paused, on.body.pausedBy], [200, true, ['switch']]);
  assert.equal(service.read('demo').version, 1);
  assert.equal(service.revisions('demo').revisions.length, 1);
  service.update({ kind: 'person' }, 'demo', { text: TEXT.replace('use:', 'run: { paused: true }\nuse:'), version: 1 });
  const off = await call('POST', PIPELINE_ROUTE_PATHS.pause, { params: { pipelineId: 'demo' }, body: { on: false } });
  assert.deepEqual([off.status, off.body.code], [409, 'PIPELINE_PAUSED_IN_FILE']);
  assert.deepEqual(service.read('demo').pausedBy, ['file', 'switch']);
});

test('the agent-changes route stops at the card\'s lastChangeId; a later change stays open', async () => {
  const { call, service } = setup();
  service.organizer.setAgentsMayOrganize({ kind: 'person' }, true);
  const agent = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1' };
  service.organizeAsAgent(agent, { tags: { demo: ['nightly'] } });
  const [drawn] = service.organizer.agentNotices();
  service.organizeAsAgent(agent, { tags: { demo: ['nightly', 'ops'] } });
  const ok = await call('POST', P.agentChange, { params: { changeId: drawn.id }, body: { answer: 'ok', lastChangeId: drawn.changes.at(-1).id } });
  assert.deepEqual([ok.status, ok.body.seen], [200, 1]);
  assert.deepEqual(service.organizer.agentNotices().map((n) => n.changes.map((c) => c.added)), [[['ops']]]);
  const stale = await call('POST', P.agentChange, { params: { changeId: drawn.id }, body: { answer: 'undo', lastChangeId: drawn.id } });
  assert.deepEqual([stale.status, stale.body.code], [409, 'PIPELINE_ORG_STALE']);
  // A lastChangeId that is not a string is refused, and the notice stays open.
  const [open] = service.organizer.agentNotices();
  for (const lastChangeId of [42, [open.changes.at(-1).id], { id: open.changes.at(-1).id }, true]) {
    for (const answer of ['undo', 'ok']) {
      const refused = await call('POST', P.agentChange, { params: { changeId: open.id }, body: { answer, lastChangeId } });
      assert.deepEqual([refused.status, refused.body.code], [409, 'PIPELINE_ORG_STALE'], JSON.stringify(lastChangeId));
    }
  }
  assert.deepEqual(service.organizer.agentNotices().map((n) => n.changes.map((c) => c.added)), [[['ops']]]);
});

test('the groups route: create, move a pipeline in, rename, collapse, delete; extra fields are not passed on', async () => {
  const { call, service, pipelineId } = setup();
  const made = await call('POST', P.groups, { body: { create: { name: 'Nightly' } } });
  assert.equal(made.status, 200);
  const groupId = made.body.groupId;
  assert.deepEqual(made.body.groups.map((g) => [g.name, g.members]), [['Nightly', []]]);
  const moved = await call('POST', P.pipeline, { params: { pipelineId: 'demo' }, body: { groupId } });
  assert.equal(moved.body.group, groupId);
  assert.equal((await call('POST', P.groups, { body: { rename: { id: groupId, name: 'Weekly' } } })).status, 200);
  assert.equal((await call('POST', P.groups, { body: { collapse: { id: groupId, collapsed: true } } })).body.groups[0].collapsed, true);
  const deeper = await call('POST', P.groups, { body: { create: { name: 'Two', parentId: groupId } } });
  const third = await call('POST', P.groups, { body: { create: { name: 'Three', parentId: deeper.body.groupId } } });
  assert.deepEqual([third.status, third.body.code], [400, 'PIPELINE_ORG_INVALID']);
  const stale = await call('POST', P.order, { body: { members: { [groupId]: [] } } });
  assert.deepEqual([stale.status, stale.body.code], [409, 'PIPELINE_ORG_STALE']);
  assert.equal((await call('POST', P.order, { body: { members: { [groupId]: [pipelineId] } } })).status, 200);
  assert.equal((await call('POST', P.groups, { body: { delete: groupId } })).body.groups.length, 0);
  assert.equal(service.list()[0].org.group, undefined);
  assert.equal(service.list().length, 1);
  const empty = await call('POST', P.groups, { body: { name: 'x' } });
  assert.deepEqual([empty.status, empty.body.code], [400, 'PIPELINE_ORG_INVALID']);
});

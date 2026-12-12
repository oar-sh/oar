import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_ERRORS as E } from '../services/project-service.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// The owner's drag on the project page: POST
// /api/projects/:projectId/milestones/:milestoneId/slices/order and
// /api/projects/:projectId/milestones/order.

const SELF = 'instance-bench';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const SLICES = '/api/projects/:projectId/milestones/:milestoneId/slices/order';
const MILESTONES = '/api/projects/:projectId/milestones/order';

// orchard: m1 (s1, s2, s3), m2 (t1), later (p1, parked), done (d1, d2 dropped, closed).
function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'orchard', name: 'Orchard' });
  for (const [key, title] of [['m1', 'Rows'], ['m2', 'Gates'], ['later', 'Fence'], ['done', 'Old']]) service.addMilestone(owner, 'orchard', { key, title });
  for (const key of ['s1', 's2', 's3']) service.addSlice(owner, 'orchard', { milestone: 'm1', key, title: key });
  service.addSlice(owner, 'orchard', { milestone: 'm2', key: 't1', title: 't1' });
  service.addSlice(owner, 'orchard', { milestone: 'later', key: 'p1', title: 'p1' });
  for (const key of ['d1', 'd2']) {
    service.addSlice(owner, 'orchard', { milestone: 'done', key, title: key });
    service.setSliceState(owner, 'orchard', key, { state: 'dropped', note: 'not needed' });
  }
  service.closeMilestone(owner, 'orchard', 'done');
  service.parkMilestone(owner, 'orchard', 'later');
  const routes = new Map();
  const logs = [];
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
    logger: { log: (line) => logs.push(line), warn() {} },
  });
  async function call(path, { body = {}, headers = {}, params = {}, principal } = {}) {
    const handler = routes.get(`POST ${path}`);
    assert.ok(handler, `POST ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers, params, query: {} }, principal), res);
    return captured;
  }
  const read = () => service.readProject('orchard', { historyLimit: 0 });
  const milestone = (key) => read().milestones.find((row) => row.key === key);
  const keys = (key) => milestone(key).slices.map((row) => row.key);
  const ids = (key, order) => order.map((sliceKey) => milestone(key).slices.find((row) => row.key === sliceKey).id);
  const milestoneKeys = () => read().milestones.map((row) => row.key);
  const milestoneIds = (order) => order.map((key) => milestone(key).id);
  const sliceOrder = (key, order, extra = {}) => call(SLICES, { params: { projectId: 'orchard', milestoneId: milestone(key).id }, body: { order: ids(key, order), version: milestone(key).version, ...extra } });
  const milestoneOrder = (order, extra = {}, options = {}) => call(MILESTONES, { params: { projectId: 'orchard' }, body: { order: milestoneIds(order), version: read().project.version, ...extra }, ...options });
  const rows = () => db.prepare('SELECT id, milestone_id, position, version FROM project_slices ORDER BY id').all();
  const milestoneRows = () => db.prepare('SELECT id, position, version FROM project_milestones ORDER BY id').all();
  const historyCount = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  return { db, service, logs, call, read, milestone, keys, ids, milestoneKeys, milestoneIds, sliceOrder, milestoneOrder, rows, milestoneRows, historyCount };
}

const snapshot = (fx) => ({ rows: fx.rows(), milestones: fx.milestoneRows(), history: fx.historyCount() });
function unchanged(fx, before) {
  assert.deepEqual(fx.rows(), before.rows);
  assert.deepEqual(fx.milestoneRows(), before.milestones);
  assert.equal(fx.historyCount(), before.history);
}

test('slices in a new order: the full list, the milestone\'s version; renumbered, the milestone\'s version moves and the slices\' stay, one history row by the owner', async () => {
  const fx = boot();
  const version = fx.milestone('m1').version;
  const sliceVersions = fx.milestone('m1').slices.map((row) => row.version);
  const history = fx.historyCount();
  const answer = await fx.sliceOrder('m1', ['s3', 's1', 's2']);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.ok, answer.body.milestoneId, answer.body.version, answer.body.order], [true, fx.milestone('m1').id, version + 1, fx.ids('m1', ['s3', 's1', 's2'])]);
  assert.deepEqual(fx.keys('m1'), ['s3', 's1', 's2']);
  assert.deepEqual(fx.milestone('m1').slices.map((row) => row.version).sort(), sliceVersions.sort());
  assert.equal(fx.historyCount(), history + 1);
  const row = fx.service.readHistory('orchard', { limit: 1 }).entries.at(-1);
  assert.deepEqual([row.action, row.actor.kind, row.milestoneId], ['slice.reorder', 'person', fx.milestone('m1').id]);
  assert.match(fx.logs.at(-1), /\[projects\] reorder slices project=[\w-]+ → ok/);

  // Keys work as well as ids; the same order changes nothing.
  const byKey = await fx.call(SLICES, { params: { projectId: 'orchard', milestoneId: 'm1' }, body: { order: ['s1', 's2', 's3'], version: fx.milestone('m1').version } });
  assert.equal(byKey.status, 200, JSON.stringify(byKey.body));
  assert.deepEqual(fx.keys('m1'), ['s1', 's2', 's3']);
  const before = snapshot(fx);
  const same = await fx.sliceOrder('m1', ['s1', 's2', 's3']);
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body.unchanged, true);
  assert.match(fx.logs.at(-1), /→ unchanged/);
  unchanged(fx, before);
});

test('a parked milestone\'s slices reorder like any open one\'s', async () => {
  const fx = boot();
  fx.service.addSlice(owner, 'orchard', { milestone: 'later', key: 'p2', title: 'p2' });
  const answer = await fx.sliceOrder('later', ['p2', 'p1']);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(fx.keys('later'), ['p2', 'p1']);
});

test('a closed milestone keeps its slices\' order: 409 PROJECT_MILESTONE_CLOSED, nothing changes', async () => {
  const fx = boot();
  const before = snapshot(fx);
  const answer = await fx.sliceOrder('done', ['d2', 'd1']);
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.milestoneClosed);
  assert.equal(answer.body.details.milestoneId, fx.milestone('done').id);
  unchanged(fx, before);
  assert.deepEqual(fx.keys('done'), ['d1', 'd2']);
});

test('slices: a stale milestone version, or a list that is not the milestone\'s slices, is a 409 conflict with the current order', async () => {
  const fx = boot();
  const current = fx.ids('m1', ['s1', 's2', 's3']);
  for (const [name, send] of [
    ['stale version', () => fx.sliceOrder('m1', ['s3', 's2', 's1'], { version: fx.milestone('m1').version - 1 })],
    ['one missing', () => fx.sliceOrder('m1', ['s3', 's1'])],
    ['one twice', () => fx.sliceOrder('m1', ['s3', 's1', 's1'])],
    ['another milestone\'s slice', () => fx.call(SLICES, { params: { projectId: 'orchard', milestoneId: 'm1' }, body: { order: ['s3', 's1', 't1'], version: fx.milestone('m1').version } })],
  ]) {
    const before = snapshot(fx);
    const answer = await send();
    assert.equal(answer.status, 409, name);
    assert.equal(answer.body.code, E.conflict, name);
    assert.deepEqual(answer.body.details.order, current, name);
    unchanged(fx, before);
  }
  // A slice added since the page was drawn: the drawn list is short now.
  const drawn = fx.ids('m1', ['s3', 's2', 's1']);
  const version = fx.milestone('m1').version;
  fx.service.addSlice(owner, 'orchard', { milestone: 'm1', key: 's4', title: 's4' });
  const before = snapshot(fx);
  const late = await fx.call(SLICES, { params: { projectId: 'orchard', milestoneId: 'm1' }, body: { order: drawn, version } });
  assert.equal(late.status, 409);
  assert.equal(late.body.details.order.length, 4);
  unchanged(fx, before);
});

test('slices: a body without a whole version or an order of text is PROJECT_INVALID; an unknown milestone or slice is 404', async () => {
  const fx = boot();
  const before = snapshot(fx);
  const good = { order: fx.ids('m1', ['s3', 's2', 's1']), version: fx.milestone('m1').version };
  for (const [name, body] of [
    ['no version', { ...good, version: undefined }],
    ['version text', { ...good, version: '2' }],
    ['no order', { ...good, order: undefined }],
    ['order text', { ...good, order: 's1,s2,s3' }],
    ['order of numbers', { ...good, order: [1, 2, 3] }],
  ]) {
    const answer = await fx.call(SLICES, { params: { projectId: 'orchard', milestoneId: 'm1' }, body });
    assert.equal(answer.status, 400, name);
    assert.equal(answer.body.code, E.invalid, name);
  }
  const nowhere = await fx.call(SLICES, { params: { projectId: 'orchard', milestoneId: 'nope' }, body: good });
  assert.equal(nowhere.status, 404);
  assert.equal(nowhere.body.code, E.milestoneNotFound);
  const stranger = await fx.call(SLICES, { params: { projectId: 'orchard', milestoneId: 'm1' }, body: { ...good, order: ['s3', 's2', 'nope'] } });
  assert.equal(stranger.status, 404);
  assert.equal(stranger.body.code, E.sliceNotFound);
  unchanged(fx, before);
});

test('milestones in a new order: every milestone, parked and closed ones too, with the project\'s version; one history row', async () => {
  const fx = boot();
  const version = fx.read().project.version;
  const history = fx.historyCount();
  const answer = await fx.milestoneOrder(['m2', 'm1', 'later', 'done']);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.ok, answer.body.version, answer.body.order], [true, version + 1, fx.milestoneIds(['m2', 'm1', 'later', 'done'])]);
  assert.deepEqual(fx.milestoneKeys(), ['m2', 'm1', 'later', 'done']);
  assert.equal(fx.historyCount(), history + 1);
  const row = fx.service.readHistory('orchard', { limit: 1 }).entries.at(-1);
  assert.deepEqual([row.action, row.actor.kind], ['milestone.reorder', 'person']);
  assert.match(fx.logs.at(-1), /\[projects\] reorder milestones project=[\w-]+ → ok/);
  const before = snapshot(fx);
  const same = await fx.milestoneOrder(['m2', 'm1', 'later', 'done']);
  assert.equal(same.body.unchanged, true);
  unchanged(fx, before);
});

test('milestones: a stale project version or another list is a 409 conflict; a bad body is PROJECT_INVALID', async () => {
  const fx = boot();
  const before = snapshot(fx);
  const stale = await fx.milestoneOrder(['m2', 'm1', 'later', 'done'], { version: fx.read().project.version - 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, E.conflict);
  const short = await fx.milestoneOrder(['m2', 'm1', 'later']);
  assert.equal(short.status, 409);
  assert.equal(short.body.code, E.conflict);
  assert.deepEqual(short.body.details.order, fx.milestoneIds(['m1', 'm2', 'later', 'done']));
  for (const [name, extra] of [['no version', { version: undefined }], ['no order', { order: undefined }], ['order of numbers', { order: [1, 2] }]]) {
    const answer = await fx.milestoneOrder(['m2', 'm1', 'later', 'done'], extra);
    assert.equal(answer.status, 400, name);
    assert.equal(answer.body.code, E.invalid, name);
  }
  unchanged(fx, before);
});

test('an archived project refuses both: PROJECT_ARCHIVED, nothing changes', async () => {
  const fx = boot();
  fx.service.updateProject(owner, 'orchard', { archived: true });
  const before = snapshot(fx);
  const slices = await fx.sliceOrder('m1', ['s3', 's2', 's1']);
  assert.equal(slices.body.code, E.archived, JSON.stringify(slices.body));
  const milestones = await fx.milestoneOrder(['m2', 'm1', 'later', 'done']);
  assert.equal(milestones.body.code, E.archived, JSON.stringify(milestones.body));
  unchanged(fx, before);
});

// Each refusal on its own: 403, and nothing moves.
async function refused(options) {
  const fx = boot();
  const before = snapshot(fx);
  for (const answer of [
    await fx.call(SLICES, { params: { projectId: 'orchard', milestoneId: 'm1' }, body: { order: ['s3', 's2', 's1'], version: fx.milestone('m1').version }, ...options }),
    await fx.milestoneOrder(['m2', 'm1', 'later', 'done'], {}, options),
  ]) {
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.equal(answer.body.code, CODES.forbidden);
  }
  unchanged(fx, before);
}

test('refused: a paired relay with its own key', async () => {
  await refused({ principal: peerPrincipal(PAIRED) });
});

test('refused: an agent session\'s token', async () => {
  await refused({ principal: agentPrincipal('c-one') });
});

test('refused: a CLI token', async () => {
  await refused({ principal: CLI_AGENT_PRINCIPAL });
});

test('refused: another relay that sends this relay\'s owner token', async () => {
  await refused({ headers: { 'x-oar-remote-origin': PAIRED.relayId } });
});

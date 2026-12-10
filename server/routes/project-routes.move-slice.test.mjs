import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_ERRORS as E } from '../services/project-service.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// The owner's "Move to milestone…": POST
// /api/projects/:projectId/slices/:sliceId/move.

const SELF = 'instance-bench';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const MOVE = '/api/projects/:projectId/slices/:sliceId/move';

// walnut: m1 (s1, s2, s3), m2 (t1), later (p1, parked), done (d1 dropped, closed).
function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut' });
  for (const [key, title] of [['m1', 'Beds'], ['m2', 'Paths'], ['later', 'Hedge'], ['done', 'Old']]) service.addMilestone(owner, 'walnut', { key, title });
  for (const key of ['s1', 's2', 's3']) service.addSlice(owner, 'walnut', { milestone: 'm1', key, title: key });
  service.addSlice(owner, 'walnut', { milestone: 'm2', key: 't1', title: 't1' });
  service.addSlice(owner, 'walnut', { milestone: 'later', key: 'p1', title: 'p1' });
  service.addSlice(owner, 'walnut', { milestone: 'done', key: 'd1', title: 'd1' });
  service.setSliceState(owner, 'walnut', 'd1', { state: 'dropped', note: 'not needed' });
  service.closeMilestone(owner, 'walnut', 'done');
  service.parkMilestone(owner, 'walnut', 'later');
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
  async function call(method, path, { body = {}, headers = {}, params = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers, params, query: {} }, principal), res);
    return captured;
  }
  const read = () => service.readProject('walnut', { historyLimit: 0 });
  const milestone = (key) => read().milestones.find((row) => row.key === key);
  const keys = (key) => milestone(key).slices.map((row) => row.key);
  const slice = (key) => read().milestones.flatMap((row) => row.slices).find((row) => row.key === key);
  // The dialog's body: the slice's and the target's versions as shown.
  const shown = (key, target, extra = {}) => ({ milestone: target, version: slice(key).version, milestoneVersion: milestone(target).version, ...extra });
  const move = (key, body, options = {}) => call('POST', MOVE, { params: { projectId: 'walnut', sliceId: key }, body, ...options });
  const rows = () => db.prepare('SELECT * FROM project_slices ORDER BY key').all();
  const historyCount = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  return { db, parts, service, logs, call, read, milestone, keys, slice, shown, move, rows, historyCount };
}

const snapshot = (fx) => ({ rows: fx.rows(), history: fx.historyCount() });
function unchanged(fx, before) {
  assert.deepEqual(fx.rows(), before.rows);
  assert.equal(fx.historyCount(), before.history);
}

test('a move to another milestone: the slice keeps its id, goes to the end or after a slice, one history row by the owner', async () => {
  const fx = boot();
  const id = fx.slice('s2').id;
  const version = fx.slice('s2').version;
  const history = fx.historyCount();
  const answer = await fx.move('s2', fx.shown('s2', 'm2'));
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.ok, answer.body.sliceId, answer.body.version, answer.body.milestoneId, answer.body.position],
    [true, id, version + 1, fx.milestone('m2').id, 2]);
  assert.equal(answer.body.fromMilestoneId, fx.milestone('m1').id);
  assert.deepEqual([fx.keys('m1'), fx.keys('m2')], [['s1', 's3'], ['t1', 's2']]);
  assert.equal(fx.historyCount(), history + 1);
  const row = fx.service.readHistory('walnut', { limit: 1 }).entries.at(-1);
  assert.deepEqual([row.action, row.actor.kind, row.sliceId], ['slice.move', 'person', id]);
  assert.match(fx.logs.at(-1), /\[projects\] move slice project=[\w-]+ → ok/);

  const after = await fx.move('s3', fx.shown('s3', 'm2', { after: 't1' }));
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.deepEqual(fx.keys('m2'), ['t1', 's3', 's2']);
});

test('within its milestone: after moves it and keeps the slice version; no after changes nothing', async () => {
  const fx = boot();
  const version = fx.slice('s1').version;
  const answer = await fx.move('s1', fx.shown('s1', 'm1', { after: 's3' }));
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.version, version);
  assert.deepEqual(fx.keys('m1'), ['s2', 's3', 's1']);
  const before = snapshot(fx);
  const same = await fx.move('s1', fx.shown('s1', 'm1'));
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body.unchanged, true);
  assert.match(fx.logs.at(-1), /→ unchanged/);
  unchanged(fx, before);
});

test('into and out of a parked milestone: the owner needs no right', async () => {
  const fx = boot();
  assert.equal((await fx.move('s1', fx.shown('s1', 'later'))).status, 200);
  assert.deepEqual(fx.keys('later'), ['p1', 's1']);
  assert.equal((await fx.move('p1', fx.shown('p1', 'm2'))).status, 200);
  assert.deepEqual(fx.keys('m2'), ['t1', 'p1']);
});

test('a closed milestone on either side refuses a move across: PROJECT_MILESTONE_CLOSED with the side', async () => {
  const fx = boot();
  for (const [key, target, side] of [['s1', 'done', 'to'], ['d1', 'm1', 'from']]) {
    const before = snapshot(fx);
    const answer = await fx.move(key, fx.shown(key, target));
    assert.equal(answer.status, 409, key);
    assert.equal(answer.body.code, E.milestoneClosed, key);
    assert.equal(answer.body.details.side, side, key);
    unchanged(fx, before);
  }
});

test('stale versions answer 409 PROJECT_CONFLICT: the slice\'s, the target\'s, and a target parked since the dialog was drawn', async () => {
  const fx = boot();
  const body = fx.shown('s1', 'm2');
  let before = snapshot(fx);
  const slice = await fx.move('s1', { ...body, version: body.version - 1 });
  assert.equal(slice.status, 409);
  assert.equal(slice.body.code, E.conflict);
  unchanged(fx, before);
  // Another slice lands in m2 meanwhile: its order moved on.
  fx.service.addSlice(owner, 'walnut', { milestone: 'm2', key: 't2', title: 't2' });
  before = snapshot(fx);
  const target = await fx.move('s1', body);
  assert.equal(target.status, 409);
  assert.equal(target.body.code, E.conflict);
  assert.deepEqual(target.body.details.order.length, 2);
  unchanged(fx, before);
  // m2 parked since the page was drawn: refused, not moved into a parked milestone unseen.
  const drawn = fx.shown('s1', 'm2');
  fx.service.parkMilestone(owner, 'walnut', 'm2');
  before = snapshot(fx);
  const parked = await fx.move('s1', drawn);
  assert.equal(parked.status, 409);
  assert.equal(parked.body.code, E.conflict);
  assert.equal(parked.body.details.state, 'parked');
  unchanged(fx, before);
});

test('the body: no milestone, an after that is not text, or no whole version or milestoneVersion is PROJECT_INVALID', async () => {
  const fx = boot();
  const before = snapshot(fx);
  const good = fx.shown('s1', 'm2');
  for (const [name, body] of [
    ['no milestone', { ...good, milestone: '' }],
    ['milestone not text', { ...good, milestone: 7 }],
    ['after not text', { ...good, after: 5 }],
    ['no version', { ...good, version: undefined }],
    ['version text', { ...good, version: '3' }],
    ['version fraction', { ...good, version: 1.5 }],
    ['no milestoneVersion', { ...good, milestoneVersion: undefined }],
    ['milestoneVersion null', { ...good, milestoneVersion: null }],
  ]) {
    const answer = await fx.move('s1', body);
    assert.equal(answer.status, 400, name);
    assert.equal(answer.body.code, E.invalid, name);
  }
  const self = await fx.move('s1', fx.shown('s1', 'm2', { after: 's2' }));
  assert.equal(self.status, 400, 'after must be a slice of the target');
  assert.equal(self.body.code, E.invalid);
  unchanged(fx, before);
});

test('an unknown slice or milestone, or another project\'s, answers 404', async () => {
  const fx = boot();
  fx.service.createProject(owner, { key: 'sketch', name: 'Sketch' });
  fx.service.addMilestone(owner, 'sketch', { key: 'x1', title: 'Lines' });
  fx.service.addSlice(owner, 'sketch', { milestone: 'x1', key: 'q1', title: 'Pencil' });
  const foreign = fx.service.readProject('sketch', { historyLimit: 0 }).milestones[0];
  const before = snapshot(fx);
  for (const key of ['nope', foreign.slices[0].id]) {
    const answer = await fx.move(key, { milestone: 'm2', version: 1, milestoneVersion: fx.milestone('m2').version });
    assert.equal(answer.status, 404, key);
    assert.equal(answer.body.code, E.sliceNotFound, key);
  }
  for (const target of ['nope', foreign.id]) {
    const answer = await fx.move('s1', { milestone: target, version: fx.slice('s1').version, milestoneVersion: 1 });
    assert.equal(answer.status, 404, target);
    assert.equal(answer.body.code, E.milestoneNotFound, target);
  }
  unchanged(fx, before);
});

test('a moving project answers PROJECT_MOVING and an archived one PROJECT_ARCHIVED; nothing changes', async () => {
  const fx = boot();
  const body = fx.shown('s1', 'm2');
  fx.db.prepare('UPDATE projects SET moving_at = ?').run('2026-12-01T08:00:00.000Z');
  let before = snapshot(fx);
  const moving = await fx.move('s1', body);
  assert.equal(moving.status, 503);
  assert.equal(moving.body.code, E.moving);
  unchanged(fx, before);
  fx.db.prepare('UPDATE projects SET moving_at = NULL').run();
  fx.service.updateProject(owner, 'walnut', { archived: true });
  before = snapshot(fx);
  const archived = await fx.move('s1', body);
  assert.equal(archived.status, 409);
  assert.equal(archived.body.code, E.archived);
  unchanged(fx, before);
});

// Each refusal on its own: 403, and nothing moves.
async function refused(fx, options) {
  const before = snapshot(fx);
  const answer = await fx.move('s1', fx.shown('s1', 'm2'), options);
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.forbidden);
  unchanged(fx, before);
}

test('refused: a paired relay with its own key', async () => {
  await refused(boot(), { principal: peerPrincipal(PAIRED) });
});

test('refused: an agent session\'s token', async () => {
  await refused(boot(), { principal: agentPrincipal('c-one') });
});

test('refused: a CLI token', async () => {
  await refused(boot(), { principal: CLI_AGENT_PRINCIPAL });
});

test('refused: another relay that sends this relay\'s owner token', async () => {
  await refused(boot(), { headers: { 'x-oar-remote-origin': PAIRED.relayId } });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS,
  REMOTE_RELAY_PROJECT_RECHECK_PATHS as RECHECK_PATHS,
} from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import {
  PROJECT_MOVE_ERRORS as MOVE,
  PROJECT_MOVE_LIMITS,
  PROJECT_MOVE_PATHS,
  checkExport,
  createProjectMove,
  exportOf,
  isDefiniteRefusal,
  isRouteMissing,
  moveBytes,
  newMoveId,
} from './project-move.mjs';
import { PROJECT_OUTBOX_LIMITS, createProjectOutbox } from './project-outbox.mjs';
import { createProjectParts, createProjectTool } from './project-tool.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import { RemoteRelayError, remoteRelayHttpError } from './remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { createSessionProjectRefs } from './session-project-ref.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { formatRelayEventLine } from '../../shared/relay-events.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';
import { createRelayEventService } from './relay-event-service.mjs';

// ─── Fixtures: three relays in one process ──────────────────────────────────
//
// tin keeps "quince" (m1: s1 implemented, s2 ready, a link, a group and a
// pending verification); elm is where it moves; oak is a third relay whose
// session c-b verifies on tin. A call between relays goes through the real
// dispatcher on both sides; `w.before` and `w.after` hooks inject faults
// before the other relay sees a request, or after it answered.

const NAMES = ['tin', 'oak', 'elm'];
const IDS = Object.fromEntries(NAMES.map((name) => [name, `relay-${name}-id`]));
const AT = '2026-12-01T08:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const REPO = { url: 'https://example.test/quince.git', branch: 'main' };
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const PATHS = { ...REMOTE_RELAY_PROJECT_PEER_PATHS, ...RECHECK_PATHS, ...PROJECT_MOVE_PATHS };
const IMPORT = PROJECT_MOVE_PATHS.import_project;
const STATUS = PROJECT_MOVE_PATHS.move_status;

function addConversation(db, id, workspace = '/home/dev/work') {
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, configured_workspace_root_path) VALUES (?, ?, ?, ?, ?)').run(id, id, AT, AT, workspace);
}

function sessionToken(conversationId) {
  return tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId });
}

// Answers that did not come from an OAR handler: a proxy's page, a bare
// status, an older OAR's page for a path it lacks, a timeout.
function pageError(status, page = '') {
  const code = status === 404 ? CODES.notFound : `${CODES.httpPrefix}${status}`;
  return new RemoteRelayError(code, `answered HTTP ${status}`, { status, remoteText: page || null });
}
const expressMissing = (path) => pageError(404, `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot POST ${path}</pre>\n</body>\n</html>`);
const timedOut = () => new RemoteRelayError(CODES.offline, 'the relay did not answer in time', { detail: 'TimeoutError' });
const refusedConnection = () => new RemoteRelayError(CODES.offline, 'not reachable (ECONNREFUSED)', { detail: 'ECONNREFUSED' });

function makeRelay(w, name) {
  const db = new Database(':memory:');
  applySchema(db);
  const relay = { name, db, logs: [], audits: [], inbound: true };
  const logger = { log: (line) => relay.logs.push(String(line)), warn: (line) => relay.logs.push(String(line)) };
  relay.parts = createProjectParts({
    db,
    selfRelayId: () => IDS[name],
    checker: { async checkCommit() { const next = w.results.length > 1 ? w.results.shift() : w.results[0]; return { result: next, ...(next === 'pending' ? { reason: 'ref_missing' } : {}), remote: 'origin', ref: 'refs/remotes/origin/main', checkedAt: new Date(w.clock.now).toISOString() }; } },
    now: () => w.clock.now,
    logger,
  });
  relay.entries = NAMES.filter((other) => other !== name).map((other) => ({
    id: `r-${other}`, relayId: IDS[other], name: `${other}-test`, url: `https://${other}.example.test`, permission: 'full', epoch: 0,
  }));
  relay.entry = (other) => relay.entries.find((entry) => entry.relayId === IDS[other]);
  relay.identity = { relayId: IDS[name], name: `${name}-test`, version: '0.9.40', remoteRelays: { protocol: 1, inbound: true, projects: 1 } };
  relay.registry = {
    list: () => relay.entries,
    get: (id) => relay.entries.find((entry) => entry.id === id) || null,
    resolve: (query) => {
      const wanted = String(query || '').replace(/^@/, '').toLowerCase();
      const found = relay.entries.find((entry) => entry.name.toLowerCase() === wanted);
      return found ? { relay: found } : { error: 'unknown', names: relay.entries.map((entry) => entry.name) };
    },
    selfIdentity: () => relay.identity,
    selfName: () => `${name}-test`,
    instanceId: () => IDS[name],
    agentRights: null,
  };
  let uuid = 0;
  relay.randomUUID = () => `${name}-id-${++uuid}`;
  relay.client = { request: (entry, method, route, opts = {}) => w.route(name, entry, method, route, opts) };
  relay.dispatcher = createRemoteRelayDispatcher({
    registry: relay.registry,
    client: relay.client,
    localClient: { request: async () => { throw new RemoteRelayError(CODES.offline, 'not part of this test'); } },
    getAgentSessionsSettings: () => ({ enabled: true }),
    repository: { hasUnlock: () => true, hasContactFrom: () => false, getConversationOrigin: () => null, listActiveLocalSessions: () => [] },
    db,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'worker', provider: 'claude', mode: 'agent', hops: 0, origins: [] }),
    requestApproval: async () => true,
    now: () => w.clock.now,
    logger,
    emitStatusEvent: () => {},
    randomUUID: relay.randomUUID,
    projects: relay.parts,
  });
  relay.outbox = relay.parts.outbox();
  relay.outbox.stop();
  relay.refs = createSessionProjectRefs({ db, selfRelayId: () => IDS[name], now: () => w.clock.now });
  relay.run = (action, args = {}, { conversationId = 'c-a' } = {}) => relay.dispatcher.dispatch({ conversationId, action, args, req: sessionToken(conversationId) });
  relay.peerFrom = (from, action, body) => relay.dispatcher.projectPeer({
    action,
    req: tagPrincipal({ headers: {}, body: structuredClone(body) }, peerPrincipal(relay.entry(from))),
    inbound: { inboundEnabled: () => relay.inbound },
  });
  // The person's tool (a restart makes a new one); its replays build the
  // calling session's origin as the dispatcher does.
  relay.tool = () => {
    const tool = createProjectTool({
      parts: relay.parts,
      registry: relay.registry,
      client: relay.client,
      randomUUID: relay.randomUUID,
      projectRefs: relay.refs,
      auditWrite: (entry) => relay.audits.push(entry),
      buildOrigin: async (ctx) => ({ relayId: IDS[name], relayName: name, conversationId: ctx.caller.conversationId, hops: 1 }),
      logger,
    });
    relay.outbox.stop();
    return tool;
  };
  // A mover on its own (the sweep after a restart, other limits), with the
  // tool's outbox and refs and the test's clock.
  relay.mover = (extra = {}) => createProjectMove({
    parts: relay.parts, db, registry: relay.registry, client: relay.client, outbox: relay.outbox, projectRefs: relay.refs,
    auditWrite: (entry) => relay.audits.push(entry), logger, now: () => w.clock.now, ...extra,
  });
  relay.service = () => relay.parts.service();
  relay.slice = (projectId, key) => db.prepare('SELECT * FROM project_slices WHERE project_id = ? AND key = ?').get(projectId, key);
  relay.moves = () => db.prepare('SELECT * FROM project_moves ORDER BY created_at, direction').all();
  relay.count = (table, projectId) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'projects' ? 'id' : 'project_id'} = ?`).get(projectId).n;
  return relay;
}

function world() {
  const w = { clock: { now: Date.parse('2026-12-01T10:00:00.000Z') }, log: [], offline: new Set(), before: [], after: [], results: ['ok'] };
  w.route = async (from, entry, method, route, opts) => {
    const to = NAMES.find((name) => IDS[name] === entry?.relayId);
    const record = { from, to, method, path: route, body: opts.body ?? null };
    w.log.push(record);
    for (const hook of w.before) await hook(record);
    if (!to || w.offline.has(to)) throw refusedConnection();
    const target = w[to];
    if (method === 'GET' && route === '/api/relay/identity') return target.registry.selfIdentity();
    const action = Object.keys(PATHS).find((key) => PATHS[key] === route);
    if (method !== 'POST' || !action) throw expressMissing(route);
    const reply = await target.dispatcher.projectPeer({
      action,
      req: tagPrincipal({ headers: {}, body: structuredClone(opts.body ?? {}) }, peerPrincipal(target.entry(from))),
      inbound: { inboundEnabled: () => target.inbound },
    });
    for (const hook of w.after) await hook(record, reply);
    if (reply.status !== 200) throw remoteRelayHttpError(entry, reply.status, reply.body);
    return reply.body;
  };
  // A fault on one path, `times` times: before the other relay sees the
  // request, or after it answered (its answer is lost).
  w.fault = (path, error, { after = false, times = 1 } = {}) => {
    let left = times;
    const hook = (record) => {
      if (record.path !== path || left <= 0) return;
      left -= 1;
      throw typeof error === 'function' ? error(record) : error;
    };
    (after ? w.after : w.before).push(hook);
  };
  w.clear = () => { w.before.length = 0; w.after.length = 0; };
  for (const name of NAMES) w[name] = makeRelay(w, name);
  const tin = w.tin.service();
  tin.createProject(owner, { key: 'quince', name: 'Quince Orchard', repo: REPO });
  tin.addMilestone(owner, 'quince', { key: 'm1', title: 'Planting' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's1', title: 'Holes' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's2', title: 'Saplings', state: 'ready' });
  tin.addLink(owner, 'quince', { kind: 'url', ref: 'https://example.com/plan', title: 'Plan' });
  tin.attachGroup(owner, 'quince', { groupId: 'grp_orchard' });
  w.quince = tin.readProject('quince').project;
  w.s1 = w.tin.slice(w.quince.id, 's1');
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress' });
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', commit: COMMIT, branch: 'main' });
  const s1 = w.tin.slice(w.quince.id, 's1');
  w.tin.db.prepare(`INSERT INTO project_verifications (id, project_id, slice_id, slice_version, evidence_json, requested_by_json, state, created_at)
    VALUES ('vrf_pending1', ?, ?, ?, '{"commit":"${COMMIT}"}', '{"kind":"agent","relayId":"${IDS.oak}"}', 'pending', ?)`).run(w.quince.id, s1.id, s1.version, AT);
  for (const name of NAMES) addConversation(w[name].db, 'c-a');
  addConversation(w.oak.db, 'c-b');
  w.sent = (path) => w.log.filter((row) => row.path === path);
  w.move = (tool = w.tin.tool()) => tool.moveProject(owner, 'quince', { toRelayId: IDS.elm });
  return w;
}

const refusal = (code, more = {}) => (error) => {
  assert.equal(error.code, code, `${error.code}: ${error.message}`);
  for (const [name, value] of Object.entries(more)) assert.deepEqual(error.details?.[name], value, name);
  return true;
};

// The project takes writes on tin again, and nothing of it is on elm.
let again = 0;
function assertStayed(w) {
  assert.equal(w.tin.service().readProject('quince').project.moving, false);
  w.tin.service().addSlice(owner, 'quince', { milestone: 'm1', key: `again-${++again}`, title: 'Again' });
  assert.equal(w.elm.count('projects', w.quince.id), 0);
  assert.equal(w.elm.count('project_slices', w.quince.id), 0);
}

function assertMoved(w) {
  assert.throws(() => w.tin.service().readProject('quince'), refusal(E.moved, { homeRelayId: IDS.elm }));
  for (const table of ['projects', 'project_milestones', 'project_slices', 'project_links', 'project_groups', 'project_history', 'project_verifications']) {
    assert.equal(w.tin.count(table, w.quince.id), 0, `${table} on tin`);
  }
  const there = w.elm.service().readProject('quince');
  assert.equal(there.project.id, w.quince.id);
  assert.equal(there.project.moving, false);
}

// ─── A move that goes through ───────────────────────────────────────────────

test('the person moves a project: elm holds every row in one go, tin keeps a redirect, history names ids only', async () => {
  const w = world();
  // An update an agent session on tin made before the move.
  const before = await w.tin.run('update_slice', { relay: 'this', project: 'quince', slice: 's2', state: 'in_progress' });
  assert.equal(before.status, 200, JSON.stringify(before.body));
  const seen = w.tin.service().readProject('quince', { historyLimit: 200 });
  const rows = { history: w.tin.count('project_history', w.quince.id), verifications: w.tin.count('project_verifications', w.quince.id) };

  const answer = await w.move();
  assert.deepEqual(answer, { ok: true, projectId: w.quince.id, moveId: answer.moveId, toRelayId: IDS.elm, state: 'moved', homeRelayId: IDS.elm });
  assertMoved(w);
  const there = w.elm.service().readProject('quince', { historyLimit: 200 });
  assert.deepEqual(there.milestones.map((m) => [m.id, m.key, m.version, m.slices.map((s) => [s.id, s.key, s.state, s.version])]),
    seen.milestones.map((m) => [m.id, m.key, m.version, m.slices.map((s) => [s.id, s.key, s.state, s.version])]));
  assert.deepEqual(there.links.map((link) => [link.kind, link.ref, link.title]), [['url', 'https://example.com/plan', 'Plan']]);
  assert.deepEqual(there.groups.map((group) => group.groupId), ['grp_orchard']);
  assert.equal(w.elm.count('project_verifications', w.quince.id), rows.verifications);
  // tin's own history, its move_start, and elm's move_in.
  assert.equal(w.elm.count('project_history', w.quince.id), rows.history + 2);
  const moveRows = w.elm.db.prepare(`SELECT action, actor_json, after_json FROM project_history WHERE action LIKE 'project.move_%' ORDER BY seq`).all();
  assert.deepEqual(moveRows.map((row) => row.action), ['project.move_start', 'project.move_in']);
  assert.deepEqual(JSON.parse(moveRows[0].after_json), { moveId: answer.moveId, toRelayId: IDS.elm });
  assert.deepEqual(JSON.parse(moveRows[1].after_json), { moveId: answer.moveId, fromRelayId: IDS.tin });
  assert.ok(moveRows.every((row) => JSON.parse(row.actor_json).relayName === ''));
  // The redirect answers PROJECT_MOVED by key and by id.
  assert.throws(() => w.tin.service().readProject(w.quince.id), refusal(E.moved, { homeRelayId: IDS.elm }));
  // One request, ids only: no local numbering, no relay names in groups.
  const [sent] = w.sent(IMPORT);
  assert.equal(w.sent(IMPORT).length, 1);
  assert.equal(w.sent(STATUS).length, 0);
  assert.equal(sent.to, 'elm');
  assert.equal(sent.body.toRelayId, IDS.elm);
  assert.equal(sent.body.export.homeRelayId, IDS.tin);
  assert.ok(sent.body.export.links.every((link) => !('id' in link)));
  assert.ok(sent.body.export.history.every((row) => !('seq' in row)));
  assert.ok(!('moving_at' in sent.body.export.project));
  assert.ok(sent.body.export.groups.every((group) => !JSON.parse(group.added_by_json).relayName));
  assert.equal(JSON.stringify(sent.body).includes('/home/dev'), false);
  // The journal on both sides; a log line with the code only on elm, an audit line on tin.
  assert.deepEqual(w.tin.moves().map((row) => [row.direction, row.state, row.peer_relay_id]), [['out', 'committed', IDS.elm]]);
  assert.deepEqual(w.elm.moves().map((row) => [row.direction, row.state, row.peer_relay_id]), [['in', 'imported', IDS.tin]]);
  assert.deepEqual(w.elm.logs.filter((line) => line.includes('peer import_project')), [`[remote-relays] peer import_project relay=${IDS.tin.slice(0, 8)} → ok`]);
  assert.deepEqual(w.tin.audits.filter((row) => row.action === 'move_project').map((row) => [row.outcome, row.ok, row.session]), [['moved', true, w.quince.id]]);
});

test('write ids of tin\'s own sessions carry tin\'s prefix on elm: a replay of a write made before the move is a duplicate there', async () => {
  const w = world();
  const before = await w.tin.run('update_slice', { relay: 'this', project: 'quince', slice: 's2', state: 'in_progress' });
  assert.equal(before.status, 200, JSON.stringify(before.body));
  const local = w.tin.db.prepare(`SELECT write_id FROM project_history WHERE write_id IS NOT NULL`).all().map((row) => row.write_id);
  assert.equal(local.length, 1);
  assert.ok(!local[0].includes(':'));
  await w.move();
  const there = w.elm.db.prepare(`SELECT write_id FROM project_history WHERE write_id IS NOT NULL`).all().map((row) => row.write_id);
  assert.deepEqual(there, [`${IDS.tin}:${local[0]}`]);
  const results = w.elm.db.prepare(`SELECT write_id FROM project_write_results`).all().map((row) => row.write_id);
  assert.ok(results.includes(`${IDS.tin}:${local[0]}`), results.join());
  // tin sends that write again, as its outbox would: elm answers the first outcome.
  const sentId = local[0].replace(/\.\d+$/, '');
  const history = w.elm.count('project_history', w.quince.id);
  const again = await w.elm.peerFrom('tin', 'update_slice', {
    args: { project: w.quince.id, slice: 's2', state: 'in_progress' }, writeId: sentId, projectRightsAllowed: [], origin: { relayId: IDS.tin, conversationId: 'c-a', hops: 1 },
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.ok(again.body.done.length >= 1 && again.body.done.every((step) => step.duplicate === true), JSON.stringify(again.body));
  assert.equal(w.elm.count('project_history', w.quince.id), history);
});

test('sessions on tin and on elm that name the project now name elm', async () => {
  const w = world();
  const slice = w.tin.slice(w.quince.id, 's2');
  w.tin.refs.write('c-a', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: slice.id });
  w.elm.refs.write('c-a', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: null, unverified: true });
  await w.move();
  assert.deepEqual({ ...w.tin.refs.read('c-a'), setAt: undefined }, { homeRelayId: IDS.elm, projectId: w.quince.id, sliceId: slice.id, setAt: undefined });
  const there = w.elm.refs.read('c-a');
  assert.equal(there.homeRelayId, IDS.elm);
  assert.equal(there.unverified, undefined, 'elm holds it: checked');
});

test('moving back replaces the redirect: tin holds the project again, elm keeps a redirect to tin', async () => {
  const w = world();
  await w.move();
  const back = await w.elm.tool().moveProject(owner, 'quince', { toRelayId: IDS.tin });
  assert.equal(back.state, 'moved');
  assert.equal(w.tin.service().readProject('quince').project.id, w.quince.id);
  assert.equal(w.tin.db.prepare('SELECT COUNT(*) AS n FROM project_redirects WHERE id = ?').get(w.quince.id).n, 0);
  assert.throws(() => w.elm.service().readProject('quince'), refusal(E.moved, { homeRelayId: IDS.tin }));
  assert.equal(w.tin.service().addSlice(owner, 'quince', { milestone: 'm1', key: 's9', title: 'Home again' }).ok, true);
});

// ─── Who may move, and to where ─────────────────────────────────────────────

test('only the person on tin may move or ask about a move; nothing is marked or sent otherwise', async () => {
  const w = world();
  const tool = w.tin.tool();
  const agent = { kind: 'agent', relayId: IDS.tin, conversationId: 'c-a' };
  await assert.rejects(tool.moveProject(agent, 'quince', { toRelayId: IDS.elm }), refusal(E.ownerOnly));
  await assert.rejects(tool.moveProject({ kind: 'agent', relayId: IDS.oak, conversationId: 'c-b' }, 'quince', { toRelayId: IDS.elm }), refusal(E.ownerOnly));
  assert.equal(w.sent(IMPORT).length, 0);
  assert.deepEqual(w.tin.moves(), []);
  assert.equal(w.tin.service().readProject('quince').project.moving, false);
  await assert.rejects(tool.cancelMove(agent, 'quince'), refusal(E.ownerOnly));
});

test('nothing starts without a current pairing, with this relay itself, or with a relay that keeps no projects or does not answer', async () => {
  const w = world();
  const tool = w.tin.tool();
  await assert.rejects(tool.moveProject(owner, 'quince', { toRelayId: 'relay-nowhere-id' }), refusal(MOVE.refused, { reason: 'not_paired' }));
  await assert.rejects(tool.moveProject(owner, 'quince', { toRelayId: IDS.tin }), refusal(MOVE.refused, { reason: 'not_paired' }));
  await assert.rejects(tool.moveProject(owner, 'quince', {}), refusal(MOVE.refused, { reason: 'not_paired' }));
  w.tin.entry('elm').identityHold = true;
  await assert.rejects(w.move(tool), refusal(MOVE.refused, { reason: 'not_paired' }));
  delete w.tin.entry('elm').identityHold;
  w.elm.identity = { ...w.elm.identity, remoteRelays: { protocol: 1, inbound: true } };
  await assert.rejects(w.move(tool), refusal(MOVE.refused, { reason: 'too_old', code: CODES.unsupported }));
  w.fault('/api/relay/identity', expressMissing('/api/relay/identity'));
  await assert.rejects(w.move(tool), refusal(MOVE.refused, { reason: 'too_old' }));
  w.offline.add('elm');
  await assert.rejects(w.move(tool), refusal(MOVE.refused, { reason: 'unreachable' }));
  assert.equal(w.sent(IMPORT).length, 0);
  assert.deepEqual(w.tin.moves(), []);
  assertStayed(w);
});

test('elm refuses a key it holds: tin clears, the project takes writes again, and that move id is refused on elm for good', async () => {
  const w = world();
  w.elm.service().createProject(owner, { key: 'quince', name: 'Another quince' });
  await assert.rejects(w.move(), refusal(MOVE.refused, { reason: 'target_refused', code: E.keyTaken }));
  assert.equal(w.sent(STATUS).length, 0, 'a refusal elm gave settles it');
  const [out] = w.tin.moves();
  assert.deepEqual([out.state, out.code], ['cancelled', E.keyTaken]);
  const actions = w.tin.db.prepare(`SELECT action, after_json FROM project_history WHERE action LIKE 'project.move_%' ORDER BY seq`).all();
  assert.deepEqual(actions.map((row) => row.action), ['project.move_start', 'project.move_end']);
  assert.equal(JSON.parse(actions[1].after_json).code, E.keyTaken);
  assert.equal(w.elm.service().readProject('quince').project.name, 'Another quince');
  assert.deepEqual(w.elm.moves().map((row) => [row.direction, row.state, row.code]), [['in', 'refused', E.keyTaken]]);
  assert.ok(w.elm.logs.includes(`[remote-relays] peer import_project relay=${IDS.tin.slice(0, 8)} → ${E.keyTaken}`), w.elm.logs.join('\n'));
  assert.deepEqual(w.tin.audits.filter((row) => row.action === 'move_project').map((row) => [row.outcome, row.ok]), [[E.keyTaken, false]]);
  // The same import again (a proxy's late copy): refused, nothing lands.
  const [sent] = w.sent(IMPORT);
  w.elm.db.prepare('DELETE FROM projects WHERE key = ?').run('quince');
  const late = await w.elm.peerFrom('tin', 'import_project', sent.body);
  assert.equal(late.status, 409);
  assert.equal(late.body.code, MOVE.refused);
  assert.equal(late.body.details.reason, 'refused_before');
  assert.equal(w.elm.count('projects', w.quince.id), 0);
  assertStayed(w);
});

test('elm refuses an id it holds, an import meant for another relay, or one whose home is not the key\'s relay', async () => {
  const w = world();
  const rows = w.tin.service().moves.rowsOf(w.quince.id);
  const body = (extra = {}) => ({ moveId: newMoveId(), toRelayId: IDS.elm, export: exportOf(rows, IDS.tin), ...extra });
  const wrongTarget = await w.elm.peerFrom('tin', 'import_project', body({ toRelayId: IDS.oak }));
  assert.equal(wrongTarget.status, 409);
  assert.equal(wrongTarget.body.details.reason, 'wrong_target');
  // oak sends tin's project: the key is oak's, the export's home is tin.
  const wrongHome = await w.elm.peerFrom('oak', 'import_project', body());
  assert.equal(wrongHome.status, 409);
  assert.equal(wrongHome.body.details.reason, 'wrong_home');
  // elm holds one of the slices' ids already.
  const taken = body();
  taken.export.project.id = 'prj_othername';
  taken.export.project.key = 'other';
  for (const table of ['milestones', 'slices', 'links', 'history', 'verifications']) for (const row of taken.export[table]) row.project_id = 'prj_othername';
  const first = await w.elm.peerFrom('tin', 'import_project', body());
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const clash = await w.elm.peerFrom('tin', 'import_project', taken);
  assert.equal(clash.status, 409);
  assert.deepEqual([clash.body.details.reason, clash.body.details.field], ['id_taken', 'milestone']);
  assert.equal(w.elm.count('projects', 'prj_othername'), 0);
  // A move id that is not one.
  const bad = await w.elm.peerFrom('tin', 'import_project', body({ moveId: 'nope' }));
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, E.invalid);
  // Every refusal with a move id is kept: none of them can land later.
  assert.deepEqual(w.elm.moves().filter((row) => row.state === 'refused').map((row) => row.code).sort(), [MOVE.refused, MOVE.refused, MOVE.refused].sort());
});

test('elm holds its pairing with tin or has its inbound switch off: its peer gate refuses the import, tin clears without asking move-status', async () => {
  for (const off of ['pairing', 'inbound']) {
    const w = world();
    if (off === 'pairing') w.elm.entry('tin').identityHold = true;
    else w.elm.inbound = false;
    await assert.rejects(w.move(), refusal(MOVE.refused, { reason: 'target_refused', code: off === 'pairing' ? CODES.peerKeyRequired : CODES.inboundDisabled }));
    assert.equal(w.sent(STATUS).length, 0);
    assertStayed(w);
  }
});

// ─── Unsure answers ─────────────────────────────────────────────────────────

const UNSURE = {
  'a proxy\'s 413 page': () => pageError(413, '<html><body><h1>413 Request Entity Too Large</h1></body></html>'),
  'a proxy\'s 413 without a body': () => pageError(413),
  'a proxy\'s 408': () => pageError(408, '<html>408 Request Timeout</html>'),
  'a proxy\'s 499': () => pageError(499),
  'a proxy\'s 403 page': () => pageError(403, '<html><h1>403 Forbidden</h1></html>'),
  'a bare 404': () => pageError(404),
  'a 404 page naming another path': () => pageError(404, '<pre>Cannot POST /api/remote-projects/import-old</pre>'),
  'a 413 with a JSON body that is not OAR\'s': () => remoteRelayHttpError({ name: 'elm-test' }, 413, { error: 'too large', code: 'PAYLOAD_TOO_LARGE' }),
  'a 502': () => pageError(502, '<html>Bad Gateway</html>'),
  'a 500 with OAR\'s code': () => remoteRelayHttpError({ name: 'elm-test' }, 500, { ok: false, code: CODES.internal }),
  'a timeout': timedOut,
};

test('an answer no OAR handler gave is unsure: tin asks move-status, never sends the import again, and follows what elm holds', async () => {
  for (const [name, make] of Object.entries(UNSURE)) {
    // elm never saw the import: it fences the move id, tin clears.
    const lost = world();
    lost.fault(IMPORT, make);
    await assert.rejects(lost.move(), refusal(MOVE.refused, { reason: 'target_refused', code: MOVE.unresolved }), name);
    assert.equal(lost.sent(IMPORT).length, 1, name);
    assert.equal(lost.sent(STATUS).length, 1, name);
    assertStayed(lost);
    assert.deepEqual(lost.elm.moves().map((row) => [row.state, row.code]), [['refused', MOVE.unresolved]], name);
    // elm imported, the answer was lost on the way: tin finishes the move.
    const held = world();
    held.fault(IMPORT, make, { after: true });
    const answer = await held.move();
    assert.equal(answer.state, 'moved', name);
    assert.equal(held.sent(IMPORT).length, 1, name);
    assertMoved(held);
  }
});

test('an older OAR: its page for a missing import path refuses without asking; its page for a missing move-status path is unsure, the project stays moving', async () => {
  const w = world();
  w.fault(IMPORT, expressMissing(IMPORT));
  await assert.rejects(w.move(), refusal(MOVE.refused, { reason: 'target_refused', code: CODES.unsupported }));
  assert.equal(w.sent(STATUS).length, 0);
  assertStayed(w);

  // elm took the import, the answer was lost, and elm went back to a release
  // without move-status: its page says nothing about what it holds.
  const old = world();
  old.fault(IMPORT, pageError(502), { after: true });
  old.fault(STATUS, expressMissing(STATUS), { times: 2 });
  const first = await old.move();
  assert.deepEqual([first.state, first.unresolved], ['moving', true]);
  assert.equal(old.elm.count('projects', old.quince.id), 1, 'elm holds its import');
  const mover = old.tin.mover();
  old.clock.now += PROJECT_MOVE_LIMITS.retryMs[0];
  await mover.sweep();
  assert.equal(old.sent(STATUS).length, 2, 'the next pass asked again');
  assert.equal(old.tin.service().readProject('quince').project.moving, true);
  assert.deepEqual(old.tin.moves().map((row) => [row.direction, row.state]), [['out', 'moving']]);
  // Upgraded again, elm answers that it holds the move: tin finishes it.
  old.clock.now += PROJECT_MOVE_LIMITS.retryMs[1];
  await mover.sweep();
  assertMoved(old);

  // A bare 404 on move-status says nothing: the project stays moving.
  const bare = world();
  bare.fault(IMPORT, pageError(502));
  bare.fault(STATUS, pageError(404));
  const answer = await bare.move();
  assert.deepEqual([answer.state, answer.unresolved], ['moving', true]);
  assert.equal(bare.tin.service().readProject('quince').project.moving, true);
});

test('a request that never left tin (the connection refused) clears at once', async () => {
  const w = world();
  w.fault(IMPORT, refusedConnection());
  await assert.rejects(w.move(), refusal(MOVE.refused, { reason: 'target_refused', code: CODES.offline }));
  assert.equal(w.sent(STATUS).length, 0);
  assertStayed(w);
});

// ─── The crash table ────────────────────────────────────────────────────────

test('row 1: tin stops after marking, before the import arrives; at the next pass elm fences the move id, tin clears, the late import is refused', async () => {
  const w = world();
  let carried = null;
  w.fault(IMPORT, (record) => { carried = record.body; return timedOut(); });
  w.fault(STATUS, timedOut());
  const answer = await w.move();
  assert.deepEqual([answer.state, answer.unresolved], ['moving', true]);
  const [out] = w.tin.moves();
  assert.equal(out.state, 'moving');
  assert.equal(out.attempts, 1);
  // After a restart, the pass is due a minute later.
  w.clear();
  const mover = w.tin.mover();
  await mover.sweep();
  assert.equal(w.sent(STATUS).length, 1, 'not before the next try');
  w.clock.now += PROJECT_MOVE_LIMITS.retryMs[0];
  await mover.sweep();
  assert.equal(w.tin.moves()[0].state, 'cancelled');
  assert.equal(w.tin.moves()[0].code, MOVE.unresolved);
  assertStayed(w);
  // The import, held up somewhere, arrives now: elm's fence refuses it.
  const late = await w.elm.peerFrom('tin', 'import_project', carried);
  assert.equal(late.status, 409);
  assert.equal(late.body.details.reason, 'refused_before');
  assert.equal(w.elm.count('projects', w.quince.id), 0);
});

test('row 2: elm imported and tin stopped before its commit: elm takes writes, tin refuses them, reads on tin carry moving: true; the pass commits', async () => {
  const w = world();
  w.fault(IMPORT, timedOut(), { after: true });
  w.fault(STATUS, timedOut());
  const answer = await w.move();
  assert.equal(answer.state, 'moving');
  // tin: reads answer, marked moving; the person's writes get 503 PROJECT_MOVING.
  const view = w.tin.service().readProject('quince');
  assert.equal(view.project.moving, true);
  assert.equal(w.tin.service().listProjects().projects.find((row) => row.key === 'quince').moving, true);
  assert.throws(() => w.tin.service().addSlice(owner, 'quince', { milestone: 'm1', key: 's3', title: 'No' }), (error) => error.code === E.moving && error.status === 503);
  // A paired relay reading on tin sees it moving too.
  const peerRead = await w.tin.peerFrom('oak', 'read_project', { args: { project: w.quince.id }, origin: { conversationId: 'c-b' } });
  assert.equal(peerRead.status, 200, JSON.stringify(peerRead.body));
  assert.equal(peerRead.body.project.moving, true);
  // elm holds it and takes writes.
  assert.equal(w.elm.service().addSlice(owner, 'quince', { milestone: 'm1', key: 's3', title: 'Yes' }).ok, true);
  // The pass a minute later asks elm and commits.
  w.clear();
  w.clock.now += PROJECT_MOVE_LIMITS.retryMs[0];
  await w.tin.mover().sweep();
  assert.equal(w.tin.moves()[0].state, 'committed');
  assertMoved(w);
  assert.equal(w.elm.slice(w.quince.id, 's3').title, 'Yes');
});

test('row 3: after tin\'s commit a paired relay\'s call follows the redirect to elm', async () => {
  const w = world();
  await w.move();
  const read = await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id }, { conversationId: 'c-b' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.project.id, w.quince.id);
  assert.ok(w.log.some((row) => row.from === 'oak' && row.to === 'elm'), 'oak asked elm');
});

test('row 4: elm does not answer: tin stays moving and asks again with a growing pause; after an hour reads show moveStuck and one log line; then it settles', async () => {
  const w = world();
  w.fault(IMPORT, timedOut(), { after: true });
  w.fault(STATUS, timedOut(), { times: 99 });
  await w.move();
  const mover = w.tin.mover();
  const asked = () => w.sent(STATUS).length;
  const pauses = [];
  let last = Date.parse(w.tin.moves()[0].next_try_at);
  pauses.push(last - w.clock.now);
  for (let round = 0; round < 4; round += 1) {
    const before = asked();
    await mover.sweep();
    assert.equal(asked(), before, 'not before the next try');
    w.clock.now = last;
    await mover.sweep();
    assert.equal(asked(), before + 1);
    const next = Date.parse(w.tin.moves()[0].next_try_at);
    pauses.push(next - w.clock.now);
    last = next;
  }
  assert.deepEqual(pauses, PROJECT_MOVE_LIMITS.retryMs);
  // Not yet an hour: no note, no line.
  assert.equal(w.tin.service().readProject('quince').project.moveStuck, undefined);
  assert.equal(w.tin.logs.filter((line) => line.includes('unresolved since')).length, 0);
  // An hour since the start: the note on reads, and one log line.
  w.clock.now = Date.parse(w.tin.moves()[0].created_at) + PROJECT_MOVE_LIMITS.stuckMs;
  const view = w.tin.service().readProject('quince');
  assert.deepEqual(view.project.moveStuck, { since: w.tin.moves()[0].created_at, toRelayId: IDS.elm, why: 'no_answer' });
  assert.deepEqual(w.tin.service().listProjects().projects[0].moveStuck, view.project.moveStuck);
  await mover.sweep();
  w.clock.now = Date.parse(w.tin.moves()[0].next_try_at);
  await mover.sweep();
  const lines = w.tin.logs.filter((line) => line.includes('unresolved since'));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(!lines[0].includes('quince') && !lines[0].includes('-test'), 'ids only');
  // elm answers: it held the project all along.
  w.clear();
  w.clock.now = Date.parse(w.tin.moves()[0].next_try_at);
  await mover.sweep();
  assertMoved(w);
  assert.equal(w.tin.service().listProjects().projects.length, 0);
});

test('moveStuck names why a move waits: no answer, unpaired (gone, identity held, key refused), older OAR; unknown after a restart until the sweep asks', async () => {
  const w = world();
  w.fault(IMPORT, timedOut(), { after: true });
  w.fault(STATUS, timedOut(), { times: 99 });
  const started = await w.move();
  assert.equal(started.state, 'moving');
  const row = () => w.tin.moves()[0];
  const projectId = row().project_id;
  // A restart: a new mover knows nothing of the last ask yet.
  const mover = w.tin.mover();
  const before = mover.moveState(projectId);
  assert.deepEqual(before, { toRelayId: IDS.elm, since: row().created_at, stuck: null }, 'no note before an hour');
  w.clock.now = Date.parse(row().created_at) + PROJECT_MOVE_LIMITS.stuckMs;
  assert.deepEqual(mover.moveState(projectId).stuck, { since: row().created_at, case: null });
  assert.equal(mover.stuckNote(projectId).why, null);
  const sweepFor = async (expected, label) => {
    w.clock.now = Math.max(w.clock.now, Date.parse(row().next_try_at));
    await mover.sweep();
    assert.equal(row().state, 'moving', label);
    assert.equal(mover.moveState(projectId).stuck.case, expected, label);
    assert.equal(w.tin.service().readProject('quince').project.moveStuck.why, expected, label);
  };
  await sweepFor('no_answer', 'a timeout');
  w.clear();
  w.fault(STATUS, refusedConnection());
  await sweepFor('no_answer', 'a relay that is down');
  const elm = w.tin.entries.find((entry) => entry.relayId === IDS.elm);
  w.tin.entries = w.tin.entries.filter((entry) => entry !== elm);
  await sweepFor('unpaired', 'no pairing');
  w.tin.entries = [...w.tin.entries, { ...elm, identityHold: true }];
  await sweepFor('unpaired', 'identity held');
  w.tin.entries = w.tin.entries.map((entry) => (entry.relayId === IDS.elm ? elm : entry));
  w.fault(STATUS, () => remoteRelayHttpError(elm, 401, { ok: false, code: CODES.unauthorized }));
  await sweepFor('unpaired', 'the key refused');
  w.fault(STATUS, expressMissing(STATUS));
  await sweepFor('too_old', 'an older OAR');
  w.fault(STATUS, pageError(404));
  await sweepFor('no_answer', 'a bare 404');
  // elm answers: the move settles and the note goes.
  w.clear();
  w.clock.now = Math.max(w.clock.now, Date.parse(row().next_try_at));
  await mover.sweep();
  assertMoved(w);
  assert.equal(mover.moveState(projectId), null);
  assert.equal(mover.stuckNote(projectId), null);
});

test('row 5:the import times out while elm still has it in hand; move-status first fences it and the import, arriving after, rolls back', async () => {
  const w = world();
  let carried = null;
  // tin gives up on the import before elm runs it.
  w.fault(IMPORT, (record) => { carried = record.body; return timedOut(); });
  await assert.rejects(w.move(), refusal(MOVE.refused, { reason: 'target_refused', code: MOVE.unresolved }));
  assertStayed(w);
  const late = await w.elm.peerFrom('tin', 'import_project', carried);
  assert.equal(late.status, 409);
  assert.equal(late.body.code, MOVE.refused);
  assert.equal(w.elm.count('projects', w.quince.id), 0);
  assert.equal(w.elm.count('project_history', w.quince.id), 0);
  // The other order: the import lands, then move-status reads it imported.
  const first = world();
  first.fault(IMPORT, timedOut(), { after: true });
  assert.equal((await first.move()).state, 'moved');
  assert.equal(first.sent(STATUS).length, 1);
  assertMoved(first);
});

test('the person asks again: not held clears, held finishes, no answer keeps it moving with PROJECT_MOVE_UNRESOLVED', async () => {
  const noAnswer = world();
  noAnswer.fault(IMPORT, timedOut());
  noAnswer.fault(STATUS, timedOut(), { times: 2 });
  const tool = noAnswer.tin.tool();
  await noAnswer.move(tool);
  await assert.rejects(tool.cancelMove(owner, 'quince'), refusal(MOVE.unresolved, { toRelayId: IDS.elm }));
  assert.equal(noAnswer.tin.service().readProject('quince').project.moving, true);
  noAnswer.clear();
  await assert.rejects(tool.cancelMove(owner, 'quince'), refusal(MOVE.refused, { reason: 'target_refused', code: MOVE.unresolved }));
  assertStayed(noAnswer);
  await assert.rejects(tool.cancelMove(owner, 'quince'), refusal(MOVE.refused, { reason: 'not_moving' }));

  const held = world();
  held.fault(IMPORT, timedOut(), { after: true });
  held.fault(STATUS, timedOut());
  const heldTool = held.tin.tool();
  await held.move(heldTool);
  const done = await heldTool.cancelMove(owner, 'quince');
  assert.deepEqual([done.state, done.homeRelayId], ['moved', IDS.elm]);
  assertMoved(held);
});

// ─── Writes on tin while it moves ───────────────────────────────────────────

test('an update of a tin session while the project moves waits on tin and lands on elm once, under tin\'s prefix; other writes get 503 PROJECT_MOVING', async () => {
  const w = world();
  w.fault(IMPORT, timedOut(), { after: true });
  w.fault(STATUS, timedOut());
  const tool = w.tin.tool();
  await w.move(tool);
  const queued = await w.tin.run('update_slice', { relay: 'this', project: 'quince', slice: 's2', state: 'in_progress' });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  assert.deepEqual([queued.body.status, queued.body.applied], ['queued', false]);
  assert.match(queued.body.note, /NOT been applied/);
  const notes = await w.tin.run('update_slice', { relay: 'this', project: 'quince', slice: 's2', notes: 'needs a right' });
  assert.equal(notes.status, 503);
  assert.equal(notes.body.code, E.moving);
  assert.equal(w.tin.outbox.waiting(IDS.tin, w.quince.id), 1);
  // A pass while it still moves leaves the row waiting on tin.
  await w.tin.outbox.pass();
  assert.equal(w.tin.outbox.waiting(IDS.tin, w.quince.id), 1);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'ready');
  // The move settles; the row now waits for elm and goes there.
  w.clear();
  await tool.cancelMove(owner, 'quince');
  assert.equal(w.tin.outbox.waiting(IDS.tin, w.quince.id), 0);
  assert.equal(w.tin.outbox.waiting(IDS.elm, w.quince.id), 1);
  await w.tin.outbox.pass();
  assert.equal(w.elm.slice(w.quince.id, 's2').state, 'in_progress');
  const landed = w.elm.db.prepare(`SELECT write_id FROM project_history WHERE write_id LIKE ?`).all(`${IDS.tin}:${queued.body.writeId}.%`);
  assert.equal(landed.length, 1);
  await w.tin.outbox.pass();
  assert.equal(w.elm.db.prepare(`SELECT COUNT(*) AS n FROM project_history WHERE write_id LIKE ?`).get(`${IDS.tin}:${queued.body.writeId}.%`).n, 1, 'once');
  assert.equal(w.tin.outbox.waiting(IDS.elm, w.quince.id), 0);
});

test('a move that did not happen runs the waiting update on tin', async () => {
  const w = world();
  w.fault(IMPORT, timedOut());
  w.fault(STATUS, timedOut());
  const tool = w.tin.tool();
  await w.move(tool);
  const queued = await w.tin.run('update_slice', { relay: 'this', project: 'quince', slice: 's2', state: 'in_progress' });
  assert.equal(queued.body.status, 'queued');
  w.clear();
  await assert.rejects(tool.cancelMove(owner, 'quince'), refusal(MOVE.refused));
  await w.tin.outbox.pass();
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'in_progress');
  assert.equal(w.tin.outbox.waiting(IDS.tin, w.quince.id), 0);
});

test('a re-check job waiting on oak follows the project: a pending verify on tin, the move, then the result lands on elm', async () => {
  const w = world();
  w.tin.db.prepare(`DELETE FROM project_verifications WHERE id = 'vrf_pending1'`).run();
  w.results = ['pending'];
  const verify = await w.oak.run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: 's1', state: 'verified', commit: COMMIT, check_note: 'ran it' }, { conversationId: 'c-b' });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').commit_check, 'pending');
  const job = () => w.oak.db.prepare(`SELECT * FROM project_outbox WHERE kind = 'recheck'`).get();
  assert.equal(job().home_relay_id, IDS.tin);
  await w.move();
  assert.equal(w.elm.slice(w.quince.id, 's1').commit_check, 'pending');
  w.results = ['ok'];
  w.clock.now += HOUR;
  for (let pass = 0; pass < 3 && job().state !== 'applied'; pass += 1) {
    await w.oak.outbox.pass();
    w.clock.now += HOUR;
  }
  assert.equal(job().state, 'applied', job().outcome_json);
  assert.equal(job().home_relay_id, IDS.elm);
  assert.equal(w.elm.slice(w.quince.id, 's1').commit_check, 'ok');
});

// ─── Size ───────────────────────────────────────────────────────────────────

// A project as large as one gets: `slices` slices with long notes, `history`
// rows whose texts are `text` characters (before and after, or after only),
// `verifications` decided verifications.
function largeRows({ slices = 50, history = 5000, verifications = 200, text = 200, both = true } = {}) {
  const P = `prj_${'p'.repeat(22)}`;
  const actor = JSON.stringify({ kind: 'agent', relayId: IDS.tin, conversationId: `c-${'x'.repeat(36)}`, calledAs: `c-${'x'.repeat(36)}`, relayName: 'tin-test', lineage: null });
  const by = JSON.parse(actor);
  const milestones = Array.from({ length: 5 }, (_, i) => ({ id: `mst_${String(i).padStart(22, '0')}`, project_id: P, position: i + 1, key: `m${i}`, title: 't'.repeat(60), goal: 'g'.repeat(300), state: 'open', closed_by_json: null, closed_at: null, version: 3, created_at: AT, updated_at: AT }));
  const rows = Array.from({ length: slices }, (_, i) => ({ id: `slc_${String(i).padStart(22, '0')}`, project_id: P, milestone_id: milestones[i % 5].id, position: i + 1, key: `s${i}`, title: 't'.repeat(80), state: 'verified', owner_verifies: 0, depends_on_json: '[]', notes_md: 'n'.repeat(600), spec_ref: 'r'.repeat(120), implemented_json: JSON.stringify({ by, commit: COMMIT, branch: 'main', at: AT }), verified_json: JSON.stringify({ by, commit: COMMIT, checkNote: 'c'.repeat(300), check: { result: 'ok', checkedAt: AT }, at: AT }), commit_check: 'ok', commit_checked_at: AT, claimed_json: null, implementers_json: JSON.stringify([by]), version: 9, created_at: AT, updated_at: AT }));
  const log = Array.from({ length: history }, (_, i) => ({ project_id: P, at: AT, actor_json: actor, action: 'slice.update', milestone_id: null, slice_id: rows[i % slices].id, before_json: both ? JSON.stringify({ notes: 'b'.repeat(text) }) : null, after_json: JSON.stringify({ notes: 'a'.repeat(text) }), write_id: `w${String(i).padStart(35, '0')}.0`, queued_at: null }));
  return {
    project: { id: P, key: 'large', name: 'Large', goal: 'g'.repeat(2000), state: 'active', paused_until: null, pause_note: '', rules_md: 'r'.repeat(4000), repo_json: JSON.stringify(REPO), stale_days: 14, created_by_json: actor, created_at: AT, updated_at: AT, archived_at: null, version: 40 },
    milestones,
    slices: rows,
    links: [],
    groups: [],
    history: log,
    writeResults: log.slice(-500).map((row) => ({ write_id: row.write_id, outcome_json: JSON.stringify({ ok: true, done: [{ step: 'update_slice', version: 9 }] }), at: AT })),
    verifications: Array.from({ length: verifications }, (_, i) => ({ id: `vrf_${String(i).padStart(22, '0')}`, project_id: P, slice_id: rows[i % slices].id, slice_version: 4, evidence_json: JSON.stringify({ commit: COMMIT, checkNote: 'e'.repeat(500), check: { result: 'ok' } }), requested_by_json: actor, state: 'verified', created_at: AT, decided_at: AT, decided_by_json: actor })),
  };
}

const sizeOf = (options) => {
  const payload = { moveId: newMoveId(), toRelayId: IDS.elm, export: exportOf(largeRows(options), IDS.tin) };
  checkExport(payload.export);
  return moveBytes(payload);
};

test('size: the cap is 16 MiB; 50 slices, 5,000 history rows and 200 verifications fit, also with every history text at its 2,000-character clip', () => {
  const cap = PROJECT_MOVE_LIMITS.maxBytes;
  assert.equal(cap, 16 * 1024 * 1024);
  assert.ok(cap < 20 * 1024 * 1024, 'below the server\'s body limit');
  const realistic = sizeOf();
  assert.ok(realistic < 6 * 1024 * 1024, `${realistic} bytes`);
  const clipped = sizeOf({ text: 2000, both: false });
  assert.ok(clipped < cap, `${clipped} bytes`);
  // Texts at the clip both before and after: about 3,600 rows reach the cap.
  assert.ok(sizeOf({ text: 2000, history: 3500 }) <= cap);
  assert.ok(sizeOf({ text: 2000, history: 3700 }) > cap);
});

test('size: an export over the cap is refused on tin before anything is marked or sent; elm refuses one too', async () => {
  const w = world();
  const small = { ...PROJECT_MOVE_LIMITS, maxBytes: 4096 };
  const mover = createProjectMove({ parts: w.tin.parts, db: w.tin.db, registry: w.tin.registry, client: w.tin.client, logger: quiet, now: () => w.clock.now, limits: small });
  await assert.rejects(mover.moveProject(owner, 'quince', { toRelayId: IDS.elm }), (error) => {
    assert.equal(error.code, E.tooLong);
    assert.equal(error.details.max, 4096);
    assert.ok(error.details.bytes > 4096);
    return true;
  });
  assert.equal(w.sent(IMPORT).length, 0);
  assert.deepEqual(w.tin.moves(), []);
  assert.equal(w.tin.db.prepare(`SELECT COUNT(*) AS n FROM project_history WHERE action = 'project.move_start'`).get().n, 0);
  assertStayed(w);
  // elm, with the same cap, refuses the request and keeps the refusal.
  const importer = createProjectMove({ parts: w.elm.parts, db: w.elm.db, registry: w.elm.registry, client: w.elm.client, logger: quiet, now: () => w.clock.now, limits: small });
  const body = { moveId: newMoveId(), toRelayId: IDS.elm, export: exportOf(w.tin.service().moves.rowsOf(w.quince.id), IDS.tin) };
  await assert.rejects(importer.handlers.import_project({ relayId: IDS.tin, body }), (error) => error.code === E.tooLong);
  assert.deepEqual(w.elm.moves().map((row) => [row.state, row.code]), [['refused', E.tooLong]]);
});

// ─── The shapes ─────────────────────────────────────────────────────────────

test('isRouteMissing: only an older OAR\'s page for exactly that path', () => {
  assert.equal(isRouteMissing(expressMissing(IMPORT), IMPORT), true);
  assert.equal(isRouteMissing(expressMissing(IMPORT), STATUS), false);
  assert.equal(isRouteMissing(pageError(404), IMPORT), false, 'a bare 404');
  assert.equal(isRouteMissing(pageError(404, `<pre>Cannot POST ${IMPORT}-old</pre>`), IMPORT), false);
  assert.equal(isRouteMissing(pageError(404, `<pre>Cannot POST ${IMPORT}/more</pre>`), IMPORT), false);
  assert.equal(isRouteMissing(remoteRelayHttpError({ name: 'x' }, 404, { ok: false, code: CODES.notFound }), IMPORT), false, 'a JSON answer');
  assert.equal(isRouteMissing(pageError(405, `<pre>Cannot POST ${IMPORT}</pre>`), IMPORT), false);
  assert.equal(isRouteMissing(new Error(`Cannot POST ${IMPORT}`), IMPORT), false);
});

test('isDefiniteRefusal: a 4xx whose JSON carries an OAR code, never a 408, 429 or 5xx', () => {
  const json = (status, code) => remoteRelayHttpError({ name: 'x' }, status, { ok: false, code });
  assert.equal(isDefiniteRefusal(json(409, E.keyTaken)), true);
  assert.equal(isDefiniteRefusal(json(409, MOVE.refused)), true);
  assert.equal(isDefiniteRefusal(json(403, CODES.peerKeyRequired)), true);
  assert.equal(isDefiniteRefusal(json(400, E.tooLong)), true);
  assert.equal(isDefiniteRefusal(json(413, 'PAYLOAD_TOO_LARGE')), false);
  assert.equal(isDefiniteRefusal(json(408, E.invalid)), false);
  assert.equal(isDefiniteRefusal(json(429, CODES.rateLimited)), false);
  assert.equal(isDefiniteRefusal(json(500, CODES.internal)), false);
  assert.equal(isDefiniteRefusal(pageError(403, '<h1>Forbidden</h1>')), false);
  assert.equal(isDefiniteRefusal(pageError(413)), false);
});

test('checkExport takes only rows it knows, linked to each other, and drops columns it does not take', () => {
  const w = world();
  const good = () => structuredClone(exportOf(w.tin.service().moves.rowsOf(w.quince.id), IDS.tin));
  const rows = checkExport(good());
  assert.equal(rows.project.id, w.quince.id);
  const extra = good();
  extra.project.secret = 'x';
  extra.slices[0].seq = 3;
  const kept = checkExport(extra);
  assert.equal('secret' in kept.project, false);
  assert.equal('seq' in kept.slices[0], false);
  const refused = (change, what) => {
    const bad = good();
    change(bad);
    assert.throws(() => checkExport(bad), (error) => error.code === MOVE.refused && error.details.reason === 'invalid_export', what);
  };
  refused((x) => { x.format = 2; }, 'format');
  refused((x) => { x.project.id = 'not-an-id'; }, 'project id');
  refused((x) => { x.project.key = 'Quince Orchard'; }, 'key not normalized');
  refused((x) => { x.project.state = 'flying'; }, 'state');
  refused((x) => { x.project.name = { a: 1 }; }, 'type');
  refused((x) => { x.project.repo_json = '{nope'; }, 'json column');
  refused((x) => { x.slices[0].milestone_id = 'mst_elsewhere'; }, 'slice names a missing milestone');
  refused((x) => { x.slices[0].project_id = 'prj_other'; }, 'slice of another project');
  refused((x) => { x.slices.push(structuredClone(x.slices[0])); }, 'a slice twice');
  refused((x) => { x.verifications[0].slice_id = 'slc_elsewhere'; }, 'verification names a missing slice');
  refused((x) => { x.links[0].kind = 'teleport'; }, 'link kind');
  refused((x) => { x.history = {}; }, 'history not a list');
  refused((x) => { delete x.project.created_by_json; }, 'required column');
  // Columns the tables hold NOT NULL, empty text allowed: a null is refused.
  for (const column of ['goal', 'pause_note', 'rules_md', 'stale_days']) refused((x) => { x.project[column] = null; }, `project ${column}`);
  refused((x) => { x.milestones[0].goal = null; }, 'milestone goal');
  refused((x) => { x.slices[0].title = null; }, 'slice title');
  refused((x) => { x.slices[0].commit_check = null; }, 'slice commit check missing');
  refused((x) => { x.slices[0].commit_check = 'maybe'; }, 'slice commit check unknown');
  const empty = good();
  empty.project.goal = '';
  empty.milestones[0].goal = '';
  assert.equal(checkExport(empty).project.goal, '');
});

test('an export with a null where elm\'s table takes none answers invalid_export before any write, and the kept refusal holds OAR\'s code', async () => {
  for (const [table, column] of [['project', 'goal'], ['project', 'pause_note'], ['project', 'rules_md'], ['project', 'stale_days'], ['milestones', 'goal']]) {
    const w = world();
    const body = { moveId: newMoveId(), toRelayId: IDS.elm, export: exportOf(w.tin.service().moves.rowsOf(w.quince.id), IDS.tin) };
    if (table === 'project') body.export.project[column] = null;
    else body.export.milestones[0][column] = null;
    const answer = await w.elm.peerFrom('tin', 'import_project', body);
    assert.equal(answer.status, 409, `${table}.${column}: ${JSON.stringify(answer.body)}`);
    assert.deepEqual([answer.body.code, answer.body.details.reason], [MOVE.refused, 'invalid_export'], `${table}.${column}`);
    assert.equal(w.elm.count('projects', w.quince.id), 0);
    assert.deepEqual(w.elm.moves().map((row) => [row.state, row.code]), [['refused', MOVE.refused]], `${table}.${column}`);
  }
});

test('the export names actors by ids only: a relay name tin gave a paired relay goes nowhere, in any table', async () => {
  const w = world();
  const marker = 'marker-name-tin-gave';
  const actor = JSON.stringify({ kind: 'agent', relayId: IDS.oak, conversationId: 'c-b', calledAs: null, relayName: marker });
  const id = w.quince.id;
  w.tin.db.prepare('UPDATE projects SET created_by_json = ? WHERE id = ?').run(actor, id);
  w.tin.db.prepare('UPDATE project_milestones SET closed_by_json = ? WHERE project_id = ?').run(actor, id);
  w.tin.db.prepare(`UPDATE project_slices SET claimed_json = ?, implemented_json = json_set(COALESCE(implemented_json, '{}'), '$.by', json(?)) WHERE project_id = ?`).run(actor, actor, id);
  w.tin.db.prepare('UPDATE project_links SET added_by_json = ? WHERE project_id = ?').run(actor, id);
  w.tin.db.prepare('UPDATE project_groups SET added_by_json = ? WHERE project_id = ?').run(actor, id);
  w.tin.db.prepare('UPDATE project_history SET actor_json = ? WHERE project_id = ?').run(actor, id);
  w.tin.db.prepare('UPDATE project_verifications SET requested_by_json = ?, decided_by_json = ? WHERE project_id = ?').run(actor, actor, id);
  const answer = await w.move();
  assert.equal(answer.state, 'moved');
  const [sent] = w.sent(IMPORT);
  assert.equal(JSON.stringify(sent.body).includes(marker), false);
  // The ids stay, nested ones too.
  assert.equal(JSON.parse(sent.body.export.project.created_by_json).relayId, IDS.oak);
  assert.equal(JSON.parse(sent.body.export.slices[0].implemented_json).by.relayId, IDS.oak);
  assert.equal(JSON.parse(sent.body.export.history[0].actor_json).conversationId, 'c-b');
});

test('the move has no timer of its own: the outbox\'s pass sweeps an open move, and its timer ends once none is open', async () => {
  const w = world();
  const timers = [];
  const outbox = createProjectOutbox({
    db: w.tin.db,
    now: () => w.clock.now,
    setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.cleared = true; },
    logger: quiet,
  });
  outbox.start();
  const mover = w.tin.mover({ outbox });
  mover.start();
  assert.deepEqual(timers, [], 'no open move, no timer');
  const fire = async () => {
    const timer = timers.shift();
    timer.fn();
    for (let round = 0; round < 50; round += 1) await new Promise((resolve) => setImmediate(resolve));
    return timer.ms;
  };
  // elm imports, the answer and the first move-status are lost.
  w.fault(IMPORT, timedOut, { after: true });
  w.fault(STATUS, timedOut);
  const first = await mover.moveProject(owner, 'quince', { toRelayId: IDS.elm });
  assert.deepEqual([first.state, first.unresolved], ['moving', true]);
  // A pass soon; the move is not due yet, the pass arms the outbox's timer.
  assert.equal(await fire(), 0);
  assert.equal(w.sent(STATUS).length, 1);
  assert.deepEqual(timers.map((timer) => timer.ms), [PROJECT_OUTBOX_LIMITS.passMs]);
  // Due: the timed pass asks elm, which holds it; nothing is armed after.
  w.clock.now += PROJECT_MOVE_LIMITS.retryMs[0];
  assert.equal(await fire(), PROJECT_OUTBOX_LIMITS.passMs);
  assert.equal(w.sent(STATUS).length, 2);
  assertMoved(w);
  assert.deepEqual(timers, []);
});

// ─── What moves along: filed cards and the watchers' last line ──────────────

function fileAsk(relay, conversationId, homeRelayId, projectId, sliceId, question) {
  const ref = JSON.stringify({ homeRelayId, projectId, sliceId, setAt: AT });
  relay.db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(ref, conversationId);
  return createRelayAskService({ db: relay.db, logger: quiet }).create({ conversationId, createdBy: conversationId, question }).id;
}

test('the cards filed under a moved project are found by its id and new home on both relays; a move that stays changes none', async () => {
  const w = world();
  const s2 = w.tin.slice(w.quince.id, 's2');
  // A session on tin and one on elm work on quince while tin keeps it.
  const onTin = fileAsk(w.tin, 'c-a', IDS.tin, w.quince.id, s2.id, 'Which rootstock?');
  const onElm = fileAsk(w.elm, 'c-a', IDS.tin, w.quince.id, s2.id, 'Which spacing?');
  const cards = (relay, home) => relay.parts.filings().ofProject({ homeRelayId: home, projectId: w.quince.id }).cards.map((card) => [card.id, card.sliceId]);
  assert.deepEqual(cards(w.tin, IDS.tin), [[onTin, s2.id]]);
  assert.deepEqual(cards(w.elm, IDS.tin), [[onElm, s2.id]]);

  // Refused on elm: the project stays, and so do the filings.
  w.fault(IMPORT, () => remoteRelayHttpError(w.tin.entry('elm'), 409, { error: 'refused', code: MOVE.refused }));
  await assert.rejects(w.move(), refusal(MOVE.refused));
  assertStayed(w);
  assert.deepEqual(cards(w.tin, IDS.tin), [[onTin, s2.id]]);
  assert.deepEqual(cards(w.elm, IDS.tin), [[onElm, s2.id]]);
  w.clear();

  await w.move();
  assertMoved(w);
  // The read by the project's home now (elm) and its id finds them on both.
  assert.deepEqual(cards(w.tin, IDS.elm), [[onTin, s2.id]], 'tin\'s card, by the new home');
  assert.deepEqual(cards(w.elm, IDS.elm), [[onElm, s2.id]], 'elm\'s card, now at home');
  assert.deepEqual(cards(w.tin, IDS.tin), []);
  assert.deepEqual(cards(w.elm, IDS.tin), []);
  // A card of another project stays as filed.
  assert.equal(w.oak.parts.filings().repoint({ oldHome: IDS.tin, projectId: w.quince.id, newHome: IDS.elm }), 0, 'oak holds none');
});

test('a third relay\'s cards under a moved project name the new home once its next call there followed the move', async () => {
  const w = world();
  const s2 = w.tin.slice(w.quince.id, 's2');
  // oak's session c-b works on quince at tin and files a card there; a card of
  // another project at tin stays as filed.
  const onOak = fileAsk(w.oak, 'c-b', IDS.tin, w.quince.id, s2.id, 'Which mulch?');
  const other = fileAsk(w.oak, 'c-a', IDS.tin, 'prj_other', null, 'Which fence?');
  const cards = (home, projectId = w.quince.id) => w.oak.parts.filings().ofProject({ homeRelayId: home, projectId }).cards.map((card) => card.id);
  assert.deepEqual(cards(IDS.tin), [onOak]);

  await w.move();
  assertMoved(w);
  // Lazy: oak has not asked yet, so its card still names tin.
  assert.deepEqual(cards(IDS.tin), [onOak]);
  assert.deepEqual(cards(IDS.elm), []);

  // tin answers PROJECT_MOVED, but elm's answer is a proxy's 503, not one for
  // the project: nothing follows yet.
  w.before.push((record) => {
    if (record.from === 'oak' && record.to === 'elm' && record.path === PATHS.read_project) throw pageError(503);
  });
  await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id }, { conversationId: 'c-b' }).catch(() => null);
  assert.ok(w.log.some((row) => row.from === 'oak' && row.to === 'tin'), 'oak asked tin');
  assert.ok(w.log.some((row) => row.from === 'oak' && row.to === 'elm' && row.path === PATHS.read_project), 'and sent the read to elm');
  assert.deepEqual(cards(IDS.tin), [onOak], 'still tin while elm did not look it up');
  w.clear();

  // The next call follows tin's PROJECT_MOVED to elm, which answers for it.
  const read = await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id }, { conversationId: 'c-b' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(cards(IDS.elm), [onOak], 'found under the project\'s id at its new home');
  assert.deepEqual(cards(IDS.tin), []);
  assert.deepEqual(cards(IDS.tin, 'prj_other'), [other], 'another project\'s card stays');
});

test('watchers of a moved project on tin get one last line naming the new home, then their subscriptions end', async () => {
  const w = world();
  const events = createRelayEventService({
    db: w.tin.db,
    stmts: { ...createSessionRepository(w.tin.db), ...createMessageRepository(w.tin.db) },
    relayName: () => 'tin-test',
    now: () => w.clock.now,
    setTimer: () => null,
    clearTimer: () => {},
    logger: quiet,
  });
  addConversation(w.tin.db, 'c-watch');
  // The tin relay's project parts with the event service wired in, as the runtime builds them.
  const parts = createProjectParts({ db: w.tin.db, selfRelayId: () => IDS.tin, relayEvents: events, now: () => w.clock.now, logger: quiet });
  const sub = events.subscribe({ watcherConversationId: 'c-watch', events: ['project_changed'], project: 'quince' });
  const service = parts.service();
  service.transact(() => service.moves.start(owner, 'quince', { moveId: 'mov_fixture', toRelayId: IDS.elm }));
  const rows = () => w.tin.db.prepare(`SELECT payload_json FROM relay_events WHERE type = 'project_changed' ORDER BY id`).all().map((row) => JSON.parse(row.payload_json));
  assert.deepEqual(rows(), [], 'marking it moving tells nothing');
  service.transact(() => service.moves.commit(w.quince.id, { toRelayId: IDS.elm }));
  const [last, ...more] = rows();
  assert.deepEqual(more, []);
  assert.deepEqual(last.detail, { projectId: w.quince.id, projectKey: 'quince', change: 'moved', toRelayId: IDS.elm, actor: 'owner' });
  assert.match(formatRelayEventLine(last), new RegExp(`project_changed: project "quince" \\(${w.quince.id}\\) moved to relay ${IDS.elm}, by the owner; this subscription has ended$`));
  assert.equal(w.tin.db.prepare('SELECT end_reason FROM relay_event_subscriptions WHERE id = ?').get(sub.id).end_reason, 'project-moved');
});

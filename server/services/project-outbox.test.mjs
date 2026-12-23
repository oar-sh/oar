import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_PROJECT_OUTBOX_CODES as OUTBOX_CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS as PEER_PATHS,
} from '../../shared/remote-relay-contract.mjs';
import { buildRelayEventMessageText } from '../../shared/relay-events.mjs';
import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createAgentRightsService } from './agent-rights-service.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { PROJECT_OUTBOX_LIMITS, createProjectOutbox, outboxFailure, outboxReason } from './project-outbox.mjs';
import { createProjectParts } from './project-tool.mjs';
import { createRelayEventService } from './relay-event-service.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import { RemoteRelayError, remoteRelayHttpError } from './remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';

// ─── Fixtures: three relays in one process ──────────────────────────────────
//
// tin keeps "quince" (m1: s1 planned, s2 ready), elm keeps "larch" (m1: l1)
// and is where quince moves; oak's sessions call them. A call between relays
// goes through the real dispatcher on both sides. A relay switched off
// refuses the connection; `w.lose` drops the answer after the home acted.

const NAMES = ['tin', 'oak', 'elm'];
const IDS = Object.fromEntries(NAMES.map((name) => [name, `relay-${name}-id`]));
const AT = '2026-12-01T08:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const DAY = 24 * 60 * 60 * 1000;

function addConversation(db, id) {
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, configured_workspace_root_path) VALUES (?, ?, ?, ?, ?)').run(id, id, AT, AT, '/home/dev/work');
}

function sessionToken(conversationId) {
  return tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId });
}

function makeRelay(w, name) {
  const db = new Database(':memory:');
  applySchema(db);
  const relay = { name, db, logs: [], rightCards: [], approvals: [], unlocks: new Set(), inbound: true };
  if (name === 'oak') {
    relay.events = createRelayEventService({
      db,
      stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
      relayName: () => 'oak-test',
      now: () => w.clock.now,
      setTimer: () => ({}),
      clearTimer: () => {},
      logger: quiet,
    });
  }
  relay.parts = createProjectParts({
    db,
    selfRelayId: () => IDS[name],
    checker: { async checkCommit() { return { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: AT }; } },
    relayEvents: relay.events || null,
    now: () => w.clock.now,
    logger: quiet,
  });
  const grants = new Set();
  let levels = { ...(w.options.levels?.[name] || {}) };
  const agentRights = createAgentRightsService({
    readLevels: () => levels,
    writeLevels: (next) => { levels = next; },
    repository: {
      hasUnlock: (conversationId, key) => grants.has(`${conversationId}\n${key}`),
      recordUnlock: (conversationId, key) => { grants.add(`${conversationId}\n${key}`); return true; },
      deleteUnlock: (conversationId, key) => grants.delete(`${conversationId}\n${key}`),
    },
    requestApproval: async (request) => {
      relay.rightCards.push(request.agentRight.right);
      return { approved: true, scope: 'once' };
    },
  });
  relay.entries = NAMES.filter((other) => other !== name).map((other) => ({
    id: `r-${other}`, relayId: IDS[other], name: `${other}-test`, url: `https://${other}.example.test`,
    permission: w.options.permissions?.[`${name}>${other}`] || 'full', epoch: 0,
  }));
  relay.entry = (other) => relay.entries.find((entry) => entry.relayId === IDS[other]);
  relay.registry = {
    list: () => relay.entries,
    get: (id) => relay.entries.find((entry) => entry.id === id) || null,
    resolve: (query) => {
      const wanted = String(query || '').replace(/^@/, '').toLowerCase();
      const found = relay.entries.find((entry) => entry.name.toLowerCase() === wanted);
      return found ? { relay: found } : { error: 'unknown', names: relay.entries.map((entry) => entry.name) };
    },
    selfIdentity: () => ({ relayId: IDS[name], name: `${name}-test`, version: '0.9.40', remoteRelays: { protocol: 1, inbound: true, projects: 1 } }),
    selfName: () => `${name}-test`,
    instanceId: () => IDS[name],
    agentRights,
  };
  let uuid = 0;
  relay.dispatcher = createRemoteRelayDispatcher({
    registry: relay.registry,
    client: { request: (entry, method, path, opts = {}) => w.route(name, entry, method, path, opts) },
    localClient: { request: async () => { throw new RemoteRelayError(CODES.offline, 'not part of this test'); } },
    getAgentSessionsSettings: () => ({ enabled: true }),
    repository: {
      hasUnlock: (conversationId, entryId) => relay.unlocks.has(`${conversationId}\n${entryId}`),
      hasContactFrom: () => false,
      getConversationOrigin: () => null,
      listActiveLocalSessions: () => [],
    },
    db,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'planner', provider: 'claude', mode: 'agent', hops: 0, origins: [] }),
    requestApproval: async (request) => { relay.approvals.push(request); return true; },
    now: () => w.clock.now,
    logger: { log: (line) => relay.logs.push(String(line)), warn: (line) => relay.logs.push(String(line)) },
    emitStatusEvent: () => {},
    randomUUID: () => `${name}-write-${++uuid}`,
    projects: relay.parts,
  });
  relay.outbox = relay.parts.outbox();
  // The tests run the sweep themselves.
  relay.outbox.stop();
  relay.unlock = (conversationId, other) => relay.unlocks.add(`${conversationId}\n${relay.entry(other).id}`);
  relay.run = (action, args = {}, { conversationId = 'c-b' } = {}) => relay.dispatcher.dispatch({ conversationId, action, args, req: sessionToken(conversationId) });
  relay.setRef = (conversationId, ref) => db.prepare('UPDATE conversations SET project_ref_json = ? WHERE id = ?')
    .run(JSON.stringify({ setAt: AT, sliceId: null, ...ref }), conversationId);
  relay.ref = (conversationId) => {
    const { setAt: _setAt, ...ref } = JSON.parse(db.prepare('SELECT project_ref_json AS ref FROM conversations WHERE id = ?').get(conversationId).ref);
    return ref;
  };
  relay.rows = () => db.prepare('SELECT * FROM project_outbox ORDER BY seq').all().map((row) => ({
    ...row, body: JSON.parse(row.body_json), outcome: row.outcome_json ? JSON.parse(row.outcome_json) : null,
  }));
  relay.told = (conversationId) => db.prepare(`SELECT * FROM relay_events WHERE type = 'project_outbox' AND watcher_conversation_id = ? ORDER BY id`).all(conversationId)
    .map((row) => JSON.parse(row.payload_json));
  relay.writeIds = () => db.prepare('SELECT write_id FROM project_write_results ORDER BY rowid').all().map((row) => row.write_id);
  relay.history = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  relay.project = (key) => db.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  relay.slice = (projectId, key) => db.prepare('SELECT * FROM project_slices WHERE project_id = ? AND key = ?').get(projectId, key);
  return relay;
}

function world(options = {}) {
  const w = { options, clock: { now: Date.parse('2026-12-01T10:00:00.000Z') }, log: [], offline: new Set(), before: [], after: [] };
  w.route = async (from, entry, method, path, opts) => {
    const to = NAMES.find((name) => IDS[name] === entry?.relayId);
    const record = { from, to, method, path, body: opts.body ?? null };
    w.log.push(record);
    for (const hook of w.before) await hook(record);
    if (!to || w.offline.has(to)) throw new RemoteRelayError(CODES.offline, `relay ${entry?.name} is not reachable (ECONNREFUSED)`, { detail: 'ECONNREFUSED' });
    const target = w[to];
    if (method === 'GET' && path === '/api/relay/identity') return target.registry.selfIdentity();
    const action = Object.keys(PEER_PATHS).find((key) => PEER_PATHS[key] === path);
    if (method !== 'POST' || !action) throw remoteRelayHttpError(entry, 404, { ok: false, error: 'Not found' });
    const calling = target.entry(from);
    const reply = await target.dispatcher.projectPeer({
      action,
      req: tagPrincipal({ headers: {}, body: structuredClone(opts.body ?? {}) }, peerPrincipal(calling)),
      inbound: { inboundEnabled: () => target.inbound },
    });
    for (const hook of w.after) await hook(record, reply);
    if (reply.status !== 200) throw remoteRelayHttpError(entry, reply.status, reply.body);
    return reply.body;
  };
  // The home acted on the write, and its answer never came back.
  w.lose = (path = PEER_PATHS.update_slice) => w.after.push((record) => {
    if (record.path === path) throw new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' });
  });
  for (const name of NAMES) w[name] = makeRelay(w, name);
  const tin = w.tin.parts.service();
  tin.createProject(owner, { key: 'quince', name: 'Quince Orchard' });
  tin.addMilestone(owner, 'quince', { key: 'm1', title: 'Planting' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's1', title: 'Holes' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's2', title: 'Saplings', state: 'ready' });
  const elm = w.elm.parts.service();
  elm.createProject(owner, { key: 'larch', name: 'Larch Hedge' });
  elm.addMilestone(owner, 'larch', { key: 'm1', title: 'Rows' });
  elm.addSlice(owner, 'larch', { milestone: 'm1', key: 'l1', title: 'Stakes', state: 'ready' });
  for (const id of ['c-b', 'c-other', 'c-none']) addConversation(w.oak.db, id);
  w.quince = w.tin.project('quince');
  w.larch = w.elm.project('larch');
  w.s1 = w.tin.slice(w.quince.id, 's1');
  w.s2 = w.tin.slice(w.quince.id, 's2');
  w.l1 = w.elm.slice(w.larch.id, 'l1');
  w.sent = (filter = {}) => w.log.filter((row) => Object.entries(filter).every(([key, value]) => row[key] === value));
  w.ownQuince = (conversationId = 'c-b') => w.oak.setRef(conversationId, { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
  return w;
}

const PROJECT_TABLES = ['projects', 'project_milestones', 'project_slices', 'project_links', 'project_groups'];

function moveProject(w, key, from, to) {
  const src = w[from].db;
  const project = src.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  const column = (table) => (table === 'projects' ? 'id' : 'project_id');
  for (const table of PROJECT_TABLES) {
    for (const row of src.prepare(`SELECT * FROM ${table} WHERE ${column(table)} = ?`).all(project.id)) {
      const names = Object.keys(row);
      w[to].db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((name) => row[name]));
    }
  }
  src.pragma('foreign_keys = OFF');
  for (const table of [...PROJECT_TABLES, 'project_history', 'project_write_results', 'project_verifications'].reverse()) {
    src.prepare(`DELETE FROM ${table} WHERE ${column(table)} = ?`).run(project.id);
  }
  src.pragma('foreign_keys = ON');
  src.prepare('INSERT INTO project_redirects (id, key, home_relay_id, moved_at) VALUES (?, ?, ?, ?)').run(project.id, project.key, IDS[to], AT);
}

const slice = (w, sliceId, state, extra = {}) => ({ project: w.quince.id, slice: sliceId, state, ...extra });
const oakWrite = (writeId) => `${IDS.oak}:${writeId}.1`;

// A row an older OAR left in oak's outbox for a home that did not answer, as
// it stored it (agent writes wait in no queue now; such rows go out once).
// `sliceRow`: the slice the update names (s1 and s2 are found by id);
// `rights`: those granted when the session made the call. Its write id.
function legacy(w, args, { action = 'update_slice', conversationId = 'c-b', projectId = w.quince.id, home = IDS.tin, sliceRow = null, rights = [], maybeSent = false, writeId = null, extra = {} } = {}) {
  w.legacyCount = (w.legacyCount || 0) + 1;
  const id = writeId || `legacy-write-${w.legacyCount}`;
  const named = sliceRow || [w.s1, w.s2].find((row) => row.id === args.slice) || null;
  w.oak.outbox.enqueue({
    home,
    projectId,
    writeId: id,
    action,
    body: { args, rights, ...extra, ...(named ? { sliceId: named.id, sliceKey: named.key } : {}) },
    maybeSent,
    conversationId,
  });
  return id;
}

// The answer of a write to a home that did not answer: at once, nothing queued.
function assertHomeOffline(answer, { unknown = null } = {}) {
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.projectHomeOffline, JSON.stringify(answer.body));
  assert.equal(answer.body.relayCode, CODES.offline);
  assert.equal(answer.body.status, undefined, 'never queued');
  if (unknown) {
    assert.equal(answer.body.details.outcome, 'unknown');
    assert.equal(answer.body.details.writeId, unknown);
    assert.match(answer.body.error, /did not answer after the write was sent .*its outcome is unknown/);
  } else {
    assert.equal('outcome' in answer.body.details, false, JSON.stringify(answer.body.details));
    assert.equal('writeId' in answer.body.details, false);
  }
}

// ─── No new write waits ─────────────────────────────────────────────────────

test('writes to a project whose home is off fail at once with PROJECT_HOME_OFFLINE and nothing is queued; another home answers', async () => {
  const w = world();
  w.ownQuince();
  w.oak.unlock('c-b', 'elm');
  w.offline.add('tin');
  w.oak.entry('tin').lastSeenAt = '2026-12-01T09:30:00.000Z';
  for (const args of [slice(w, w.s1.id, 'in_progress'), slice(w, w.s2.id, 'in_progress'), slice(w, w.s1.id, 'implemented')]) {
    const answer = await w.oak.run('update_slice', args);
    assertHomeOffline(answer);
    assert.equal(answer.body.relay, 'tin-test');
    assert.deepEqual([answer.body.details.homeRelayId, answer.body.details.lastSeenAt], [IDS.tin, '2026-12-01T09:30:00.000Z']);
    assert.match(answer.body.error, /Relay "tin-test", the project's home, is offline \(last seen 2026-12-01T09:30:00\.000Z\)\. Nothing was sent or changed, and nothing waits in a queue/);
  }
  assert.deepEqual(w.oak.rows(), []);
  assert.equal(w.oak.rightCards.length, 0);
  // A read alike: nothing was read.
  const read = await w.oak.run('read_project', { project: w.quince.id });
  assert.equal(read.body.code, CODES.projectHomeOffline, JSON.stringify(read.body));
  assert.match(read.body.error, /Nothing was read/);

  // Project Q on elm meanwhile: answered at once.
  const other = await w.oak.run('update_slice', { relay: 'elm-test', project: w.larch.id, slice: 'l1', state: 'in_progress' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(w.elm.slice(w.larch.id, 'l1').state, 'in_progress');

  // tin is back: nothing was waiting, nothing lands but the new write.
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  assert.deepEqual(w.tin.writeIds(), []);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'planned');
  const again = await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress'));
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(w.tin.writeIds().length, 1);
  assert.deepEqual(w.oak.rows(), []);
});

// ─── Order ───────────────────────────────────────────────────────────────────

test('rows an older OAR queued for a home that was off are applied in order; another home is not held; a new write does not overtake', async () => {
  const w = world();
  w.ownQuince();
  w.oak.unlock('c-b', 'elm');
  const queued = [slice(w, w.s1.id, 'in_progress'), slice(w, w.s2.id, 'in_progress'), slice(w, w.s1.id, 'implemented')].map((args) => legacy(w, args));
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.kind, row.state, row.maybe_sent]), queued.map((id) => [id, 'write', 'queued', 0]));

  // Project Q on elm meanwhile: answered at once.
  const other = await w.oak.run('update_slice', { relay: 'elm-test', project: w.larch.id, slice: 'l1', state: 'in_progress' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(w.elm.slice(w.larch.id, 'l1').state, 'in_progress');
  assert.deepEqual(w.tin.writeIds(), []);

  // A new write runs the queue first, then goes out.
  const fourth = await w.oak.run('update_slice', slice(w, w.s2.id, 'implemented'));
  assert.equal(fourth.status, 200, JSON.stringify(fourth.body));
  const writes = w.tin.writeIds();
  assert.deepEqual(writes.slice(0, 3), queued.map(oakWrite));
  assert.equal(writes.length, 4);
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied', 'applied']);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented');
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'implemented');
  assert.deepEqual(w.oak.told('c-b'), [], 'all applied: nothing told');
});

test('a row an older OAR queued is replayed once and settled: a later pass and a later write send it no more', async () => {
  const w = world();
  w.ownQuince();
  const id = legacy(w, slice(w, w.s1.id, 'in_progress'));
  await w.oak.outbox.pass();
  const [row] = w.oak.rows();
  assert.equal(row.state, 'applied', JSON.stringify(row.outcome));
  assert.equal(row.outcome.duplicate ?? false, false);
  assert.deepEqual(w.tin.writeIds(), [oakWrite(id)]);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'in_progress');
  assert.equal(w.oak.outbox.waiting(IDS.tin, w.quince.id), 0);
  await w.oak.outbox.pass();
  const read = await w.oak.run('read_project', { project: w.quince.id });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.pendingWrites, undefined, 'nothing pending');
  const next = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented'));
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).filter((sent) => sent.body.writeId === id).length, 1, 'sent once');
  assert.deepEqual(w.oak.rows().map((entry) => entry.state), ['applied']);
  assert.deepEqual(w.oak.told('c-b'), []);
});

test('a new write behind a queue that cannot empty is refused with older updates waiting and stores nothing; once the queue is out it applies', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  // tin answers reads but not writes: the queue does not empty.
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  for (const args of [slice(w, w.s2.id, 'in_progress'), { project: w.quince.id, slice: 's2', notes: 'deeper' }, slice(w, w.s1.id, 'implemented')]) {
    const answer = await w.oak.run('update_slice', args);
    assert.equal(answer.status, 503, JSON.stringify(answer.body));
    assert.equal(answer.body.code, CODES.offline);
    assert.match(answer.body.error, /older queued updates for this project yet, and a new update does not overtake them\. Nothing was sent or changed/);
  }
  assert.equal(w.oak.rows().length, 1);
  assert.deepEqual(w.tin.writeIds(), []);
  assert.equal(w.oak.rightCards.length, 0);
  w.before.length = 0;
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied']);
  const after = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented'));
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented');
  assert.equal(w.oak.rows().length, 1);
});

test('a new write behind a queue that cannot empty names a slice the read does not show by id: refused, nothing stored; it applies after the queue', async () => {
  const w = world();
  w.ownQuince();
  w.tin.parts.service().addSlice(owner, 'quince', { milestone: 'm1', key: 's3', title: 'Fence', state: 'ready' });
  const s3 = w.tin.slice(w.quince.id, 's3');
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  // tin takes no write, and its read misses s3, as one from before the queue would.
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  w.after.push((record, reply) => {
    if (record.path !== PEER_PATHS.read_project) return;
    for (const milestone of reply.body.milestones || []) milestone.slices = milestone.slices.filter((entry) => entry.id !== s3.id);
  });
  const next = await w.oak.run('update_slice', slice(w, s3.id, 'in_progress'));
  assert.equal(next.status, 503, JSON.stringify(next.body));
  assert.equal(next.body.code, CODES.offline);
  assert.match(next.body.error, /a new update does not overtake them/);
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.body.args.slice]), [[first, w.s1.id]]);
  w.before.length = 0;
  w.after.length = 0;
  const again = await w.oak.run('update_slice', slice(w, s3.id, 'in_progress'));
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const writes = w.tin.writeIds();
  assert.equal(writes[0], oakWrite(first));
  assert.equal(writes.length, 2);
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied']);
  assert.equal(w.tin.slice(w.quince.id, 's3').state, 'in_progress');
});

test('a new write behind a queued update_project that cannot go out names its new slice by key: refused, nothing stored; after the queue it applies', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  legacy(w, { project: w.quince.id, slices: { add: [{ milestone: 'm1', key: 's3', title: 'Fence' }] } }, { action: 'update_project', rights: ['slices'], maybeSent: true });
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_project) throw new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' });
  });
  const early = await w.oak.run('update_slice', { project: w.quince.id, slice: 's3', state: 'in_progress' });
  assert.equal(early.status, 503, JSON.stringify(early.body));
  assert.equal(early.body.code, CODES.offline);
  assert.match(early.body.error, /older queued updates/);
  assert.doesNotMatch(early.body.error, /does not show slice/);
  assert.deepEqual(w.oak.rows().map((row) => [row.action, row.state]), [['update_project', 'queued']]);
  w.before.length = 0;
  const later = await w.oak.run('update_slice', { project: w.quince.id, slice: 's3', state: 'in_progress' });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  assert.equal(w.tin.slice(w.quince.id, 's3').state, 'in_progress');
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied']);
});

test('a new write is planned on the project as the queue left it: planned after a waiting drop asks for the right and applies', async () => {
  const w = world();
  w.ownQuince();
  legacy(w, slice(w, w.s2.id, 'dropped', { note: 'not this year' }), { rights: ['slices'], maybeSent: true });
  assert.deepEqual(w.oak.rightCards, []);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'ready');
  // Read now, s2 is ready (planned needs no right); after the drop it is dropped.
  const planned = await w.oak.run('update_slice', slice(w, w.s2.id, 'planned'));
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.deepEqual(w.oak.rightCards, ['slices']);
  assert.deepEqual(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).at(-1).body.projectRightsAllowed, ['slices']);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'planned');
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied']);
});

test('a new write is planned on the project as the queue left it: a verified after another session\'s waiting implemented runs the commit check and applies', async () => {
  const w = world();
  w.ownQuince();
  w.ownQuince('c-other');
  w.tin.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify({ url: 'https://example.test/quince.git', branch: 'main' }), w.quince.id);
  assert.equal((await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress'), { conversationId: 'c-other' })).status, 200);
  legacy(w, slice(w, w.s1.id, 'implemented', { commit: COMMIT, branch: 'main' }), { conversationId: 'c-other' });
  // Read now, s1 is in progress (no commit check); after the queue it is implemented.
  const verified = await w.oak.run('update_slice', slice(w, w.s1.id, 'verified', { commit: COMMIT, check_note: 'ran it' }));
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const sent = w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).at(-1);
  assert.equal(sent.body.args.state, 'verified');
  assert.equal(sent.body.commitCheck?.result, 'ok');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
  // The write, and the settled drift watch the ok check leaves.
  assert.deepEqual(w.oak.rows().map((row) => [row.kind, row.action, row.state, !!row.outcome?.watch]), [['write', 'update_slice', 'applied', false], ['recheck', 'commit_check_result', 'applied', true]]);
});

// ─── A refused replay ────────────────────────────────────────────────────────

test('a refused replay is settled with its outcome and the queue goes on; the live caller is told once, an archived one not', async () => {
  const w = world();
  w.ownQuince();
  w.ownQuince('c-other');
  // A read before: the told outcome names the project and slices by key too.
  assert.equal((await w.oak.run('read_project', { project: 'quince' })).status, 200);
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  const second = legacy(w, slice(w, w.s2.id, 'in_progress'));
  legacy(w, slice(w, w.s2.id, 'in_progress'), { conversationId: 'c-other' });
  const third = legacy(w, slice(w, w.s1.id, 'implemented'));
  // The owner verifies s2 meanwhile.
  const tin = w.tin.parts.service();
  tin.setSliceState(owner, w.quince.id, w.s2.id, { state: 'in_progress' });
  tin.setSliceState(owner, w.quince.id, w.s2.id, { state: 'implemented' });
  tin.setSliceState(owner, w.quince.id, w.s2.id, { state: 'verified', checkNote: 'looked at it' });
  w.oak.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run('c-other');
  await w.oak.outbox.pass();
  const rows = w.oak.rows();
  assert.deepEqual(rows.map((row) => row.state), ['applied', 'refused', 'refused', 'applied']);
  assert.equal(rows[1].outcome.code, rows[2].outcome.code);
  assert.equal(rows[1].outcome.sliceState, 'verified');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented');
  assert.deepEqual(w.sent({ path: PEER_PATHS.update_slice }).filter((row) => row.body.origin.conversationId === 'c-other').length, 1, 'the archived caller\'s row went out');
  const told = w.oak.told('c-b');
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((row) => [row.writeId, row.outcome]), [
    [first, 'applied'], [second, 'refused'], [third, 'applied'],
  ]);
  assert.equal(told[0].detail.rows[1].reason, outboxReason(rows[1].outcome.code, { state: 'verified' }) || undefined);
  assert.deepEqual(w.oak.told('c-other'), []);
  const line = buildRelayEventMessageText([told[0]]);
  assert.match(line, /project_outbox: the updates this session queued for project "quince" \(prj_[^)]+\) on relay "tin-test"/);
  assert.match(line, new RegExp(`update_slice slice s2 \\(${w.s2.id}\\) to in_progress \\(write ${second}\\) → refused ${rows[1].outcome.code}`));
});

test('a queued row that carries a version is refused, never applied, when its home does not check versions; told, and the queue goes on', async () => {
  const w = world();
  w.ownQuince();
  // A live write with a version to that home: refused before anything is sent.
  const live = await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress', { version: 1 }));
  assert.equal(live.status, 409, JSON.stringify(live.body));
  assert.equal(live.body.code, CODES.projectHomeOutdated);
  assert.match(live.body.error, /runs an older OAR that does not check the version a write carries .*nothing was sent or changed/);
  assert.equal(w.sent({ to: 'tin', method: 'POST' }).length, 0);
  const s1Version = w.tin.slice(w.quince.id, 's1').version;
  const versioned = legacy(w, slice(w, w.s1.id, 'in_progress', { version: s1Version }));
  const plain = legacy(w, slice(w, w.s2.id, 'in_progress'));
  await w.oak.outbox.pass();
  const rows = w.oak.rows();
  assert.deepEqual(rows.map((row) => [row.write_id, row.state]), [[versioned, 'refused'], [plain, 'applied']]);
  assert.equal(rows[0].outcome.code, CODES.projectHomeOutdated);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).filter((row) => row.body.writeId === versioned).length, 0, 'never sent');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'planned');
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'in_progress');
  assert.deepEqual(w.tin.writeIds(), [oakWrite(plain)]);
  const [told] = w.oak.told('c-b');
  assert.deepEqual(told.detail.rows.map((row) => [row.writeId, row.outcome, row.code ?? null]), [[versioned, 'refused', CODES.projectHomeOutdated], [plain, 'applied', null]]);
  assert.equal(told.detail.rows[0].reason, 'that relay runs an older OAR that does not check its version');

  // A home that checks versions (projects 3) takes the same kind of row.
  const z = world();
  z.ownQuince();
  const identity = z.tin.registry.selfIdentity();
  z.tin.registry.selfIdentity = () => ({ ...identity, remoteRelays: { ...identity.remoteRelays, projects: 3 } });
  const checked = legacy(z, slice(z, z.s1.id, 'in_progress', { version: z.tin.slice(z.quince.id, 's1').version }));
  await z.oak.outbox.pass();
  assert.deepEqual(z.oak.rows().map((row) => [row.write_id, row.state]), [[checked, 'applied']]);
  assert.equal(z.tin.slice(z.quince.id, 's1').state, 'in_progress');
});

// ─── What never queues ───────────────────────────────────────────────────────

test('while the home is off every write answers PROJECT_HOME_OFFLINE and stores nothing; a 403, any 4xx and a 429 answer as they are', async () => {
  const w = world({ permissions: { 'oak>elm': 'read' }, levels: { oak: { slices: 'always', projects: 'always' } } });
  w.ownQuince();
  w.oak.unlock('c-b', 'elm');
  w.offline.add('tin');
  for (const [what, args] of [
    ['update_project', ['update_project', { project: w.quince.id, goal: 'More fruit' }]],
    ['notes', ['update_slice', { project: w.quince.id, slice: w.s1.id, notes: 'later' }]],
    ['dropped', ['update_slice', slice(w, w.s1.id, 'dropped', { note: 'not needed' })]],
    ['planned', ['update_slice', slice(w, w.s2.id, 'planned')]],
    ['a key no ref resolves', ['update_slice', { project: 'quince', slice: 's1', state: 'in_progress' }]],
    ['a slice key', ['update_slice', { project: w.quince.id, slice: 's1', state: 'in_progress' }]],
    ['a verified with an unknown repo', ['update_slice', slice(w, w.s1.id, 'verified', { commit: COMMIT, check_note: 'ran it' })]],
  ]) {
    const answer = await w.oak.run(...args);
    assert.equal(answer.body.code, CODES.projectHomeOffline, `${what}: ${JSON.stringify(answer.body)}`);
    assertHomeOffline(answer);
  }
  assert.equal(w.oak.rightCards.length, 0);
  assert.deepEqual(w.oak.rows(), []);
  // The home answers: a 403 here, its 4xx and its 429 answer now.
  w.offline.delete('tin');
  const forbidden = await w.oak.run('update_slice', { relay: 'elm-test', project: w.larch.id, slice: 'l1', state: 'in_progress' });
  assert.equal(forbidden.status, 403);
  const missing = await w.oak.run('update_slice', { project: w.quince.id, slice: 'nope', state: 'in_progress' });
  assert.equal(missing.body.code, E.sliceNotFound);
  w.after.push((record, reply) => {
    if (record.path === PEER_PATHS.update_slice) Object.assign(reply, { status: 429, body: { ok: false, code: CODES.rateLimited, error: 'slow down' } });
  });
  const slow = await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress'));
  assert.equal(slow.status, 429);
  w.after.length = 0;
  assert.deepEqual(w.oak.rows(), []);
  // With the project read before (the calls above read it), a key-only update does not wait either.
  w.offline.add('tin');
  const byKey = await w.oak.run('update_slice', { project: 'quince', slice: 's1', state: 'in_progress' });
  assertHomeOffline(byKey);
  // Nor does one of a session whose own project is another one.
  w.oak.setRef('c-other', { homeRelayId: IDS.tin, projectId: 'prj_another' });
  w.oak.unlock('c-other', 'tin');
  const otherKey = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'in_progress' }, { conversationId: 'c-other' });
  assertHomeOffline(otherKey);
  assert.deepEqual(w.oak.rows(), []);
});

test('the last read is in memory only: a fresh outbox resolves no key', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const outbox = createProjectOutbox({ db, setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  const own = { homeRelayId: IDS.tin, projectId: 'prj_q' };
  const view = { project: { id: 'prj_q', key: 'quince', repo: { url: 'https://example.test/q.git', branch: 'main' } }, milestones: [{ slices: [{ id: 'slc_1', key: 's1' }] }] };
  assert.equal(outbox.resolveIds(IDS.tin, own, { project: 'quince', slice: 's1' }), null);
  assert.equal(outbox.knownRepo(IDS.tin, 'prj_q'), null);
  outbox.remember(IDS.tin, view);
  assert.deepEqual(outbox.resolveIds(IDS.tin, own, { project: 'quince', slice: 's1' }), { projectId: 'prj_q', sliceId: 'slc_1', sliceKey: 's1' });
  assert.deepEqual(outbox.knownRepo(IDS.tin, 'prj_q'), { repo: view.project.repo });
  assert.equal(outbox.resolveIds(IDS.elm, own, { project: 'quince', slice: 's1' }), null, 'another relay');
  const restarted = createProjectOutbox({ db, setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  assert.equal(restarted.resolveIds(IDS.tin, own, { project: 'quince', slice: 's1' }), null);
});

// ─── Same write id ───────────────────────────────────────────────────────────

for (const [action, args, path] of [
  ['update_slice with notes (a right)', (w) => ['update_slice', { project: w.quince.id, slice: 's1', notes: 'dig deeper' }], PEER_PATHS.update_slice],
  ['update_project', (w) => ['update_project', { project: w.quince.id, milestones: { add: [{ key: 'm3', title: 'Harvest' }] } }], PEER_PATHS.update_project],
]) {
  test(`${action}: a timeout after the home applied it answers PROJECT_HOME_OFFLINE, outcome unknown, with its write id and queues nothing; a legacy row under that id replays as a duplicate with one history row`, async () => {
    const w = world({ levels: { oak: { slices: 'always' } } });
    w.ownQuince();
    w.lose(path);
    const before = w.tin.history();
    const answer = await w.oak.run(...args(w));
    const sent = w.sent({ path });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].body.writeId, sent[0].body.writeId, 'sent again under the same id');
    assertHomeOffline(answer, { unknown: sent[0].body.writeId });
    assert.match(answer.body.error, /Read the project there before you write again; nothing waits in a queue/);
    assert.deepEqual(w.oak.rows(), []);
    assert.equal(w.tin.history(), before + 1);
    w.after.length = 0;
    // The same loss, queued by an older OAR under that write id: its replay is a duplicate there.
    const { relay: _relay, ...rest } = args(w)[1];
    legacy(w, rest, { action: args(w)[0], writeId: sent[0].body.writeId, rights: ['slices'], maybeSent: true, sliceRow: args(w)[0] === 'update_slice' ? w.s1 : null });
    await w.oak.outbox.pass();
    const [settled] = w.oak.rows();
    assert.equal(settled.state, 'applied');
    assert.equal(settled.outcome.duplicate, true);
    const replayed = w.sent({ path }).at(-1);
    assert.equal(replayed.body.writeId, sent[0].body.writeId);
    assert.deepEqual(replayed.body.projectRightsAllowed, ['slices']);
    assert.equal(w.tin.history(), before + 1);
    assert.deepEqual(w.oak.told('c-b'), []);
  });
}

test('update_project with slices.move whose answer is lost answers PROJECT_HOME_OFFLINE, outcome unknown; nothing waits, with or without a move', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  w.tin.parts.service().addMilestone(owner, 'quince', { key: 'm2', title: 'Pruning' });
  w.lose(PEER_PATHS.update_project);
  const answer = await w.oak.run('update_project', { project: w.quince.id, milestones: { add: [{ key: 'm3', title: 'Harvest' }] }, slices: { move: [{ slice: 's2', milestone: 'm2' }] } });
  assertHomeOffline(answer, { unknown: w.sent({ path: PEER_PATHS.update_project })[0].body.writeId });
  assert.deepEqual(w.oak.rows(), []);
  // The home did apply it; only its answer was lost.
  const m2 = w.tin.db.prepare('SELECT id FROM project_milestones WHERE project_id = ? AND key = ?').get(w.quince.id, 'm2');
  assert.equal(w.tin.slice(w.quince.id, 's2').milestone_id, m2.id);
  // Without a move the same loss answers alike.
  const plain = await w.oak.run('update_project', { project: w.quince.id, milestones: { add: [{ key: 'm4', title: 'Storing' }] } });
  assertHomeOffline(plain, { unknown: w.sent({ path: PEER_PATHS.update_project }).at(-1).body.writeId });
  assert.deepEqual(w.oak.rows(), []);
});

test('only the write request itself may have reached the home: a move whose new home\'s identity times out answers PROJECT_HOME_OFFLINE without an unknown outcome', async () => {
  for (const action of ['update_slice', 'update_project']) {
    const args = action === 'update_slice' ? (w) => slice(w, w.s1.id, 'in_progress') : (w) => ({ project: w.quince.id, milestones: { add: [{ key: 'm3', title: 'Harvest' }] } });
    const w = world({ levels: { oak: { slices: 'always' } } });
    w.ownQuince();
    let moved = false;
    w.before.push((record) => {
      if (record.to === 'tin' && record.path === PEER_PATHS[action] && !moved) {
        moved = true;
        moveProject(w, 'quince', 'tin', 'elm');
      }
      if (record.to === 'elm' && record.method === 'GET') throw new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' });
    });
    const answer = await w.oak.run(action, args(w));
    assertHomeOffline(answer);
    assert.deepEqual(w.oak.rows(), [], action);
  }
});

test('read_project from this relay lists the pending updates and marks their slices', async () => {
  const w = world();
  w.ownQuince();
  const queued = legacy(w, slice(w, w.s2.id, 'in_progress'), { maybeSent: true });
  // The read answers before any pass delivers the row.
  const read = await w.oak.run('read_project', { project: 'quince' });
  assert.deepEqual(read.body.pendingWrites, [{ writeId: queued, action: 'update_slice', sliceId: w.s2.id, state: 'in_progress', queuedAt: new Date(w.clock.now).toISOString(), status: 'queued', outcome: 'unknown' }]);
  const slices = read.body.milestones.flatMap((milestone) => milestone.slices);
  assert.deepEqual(slices.map((entry) => [entry.key, entry.updatePending === true]), [['s1', false], ['s2', true]]);
  // A slice read lists only that slice's pending updates.
  const two = await w.oak.run('read_project', { project: 'quince', slice: 's2' });
  assert.equal(two.status, 200, JSON.stringify(two.body));
  assert.deepEqual([two.body.slice.key, two.body.slice.updatePending, two.body.pendingWrites], ['s2', true, read.body.pendingWrites]);
  const one = await w.oak.run('read_project', { project: 'quince', slice: 's1' });
  assert.deepEqual([one.body.slice.key, one.body.slice.updatePending, one.body.pendingWrites], ['s1', undefined, undefined]);
});

// ─── A queued verified ───────────────────────────────────────────────────────

for (const reopened of [false, true]) {
  test(`a queued verified an older OAR left carries the commit check of call time${reopened ? '; a slice reopened meanwhile refuses it, and that is told' : ' and the home stores its time'}`, async () => {
    const w = world();
    w.ownQuince();
    const tin = w.tin.parts.service();
    const repo = { url: 'https://example.test/quince.git', branch: 'main' };
    w.tin.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify(repo), w.quince.id);
    tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress' });
    tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', commit: COMMIT, branch: 'main' });
    assert.equal((await w.oak.run('read_project', { project: 'quince' })).status, 200);
    // The check oak made when the session called, stored with the row.
    const commitCheck = await w.oak.parts.verifier().checkForVerify({ conversationId: 'c-b', repo, commit: COMMIT });
    legacy(w, slice(w, w.s1.id, 'verified', { commit: COMMIT, check_note: 'ran it' }), { extra: { commitCheck, repo } });
    const [row] = w.oak.rows();
    assert.equal(row.body.commitCheck.checkedAt, AT);
    assert.equal(row.body.commitCheck.result, 'ok');
    if (reopened) tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress', note: 'one more pass' });
    w.clock.now += 60_000;
    await w.oak.outbox.pass();
    const [settled] = w.oak.rows();
    if (!reopened) {
      assert.equal(settled.state, 'applied', JSON.stringify(settled.outcome));
      assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
      assert.equal(w.tin.slice(w.quince.id, 's1').commit_checked_at, AT);
      assert.deepEqual(w.oak.told('c-b'), []);
      return;
    }
    assert.equal(settled.state, 'refused');
    assert.equal(settled.outcome.code, E.transition);
    assert.equal(settled.outcome.sliceState, 'in_progress');
    const [told] = w.oak.told('c-b');
    assert.equal(told.detail.rows[0].reason, 'the slice is in_progress now');
    assert.ok(!JSON.stringify(told).includes('ran it'), 'the check note stays out');
  });
}

test('a commit id padded with zeros answers PROJECT_HOME_OFFLINE while the home is off and is refused here once it answers; nothing is queued or sent', async () => {
  const w = world();
  w.ownQuince();
  const tin = w.tin.parts.service();
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress' });
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', commit: COMMIT, branch: 'main' });
  assert.equal((await w.oak.run('read_project', { project: 'quince' })).status, 200);
  w.offline.add('tin');
  const padded = `bbbf8c85${'0'.repeat(32)}`;
  for (const state of ['implemented', 'verified']) {
    assertHomeOffline(await w.oak.run('update_slice', { project: 'quince', slice: 's1', state, commit: padded, check_note: 'ran it' }));
  }
  w.offline.delete('tin');
  for (const state of ['implemented', 'verified']) {
    const answer = await w.oak.run('update_slice', { project: 'quince', slice: 's1', state, commit: padded, check_note: 'ran it' });
    assert.equal(answer.status, 400, JSON.stringify(answer.body));
    assert.equal(answer.body.code, E.invalid);
    assert.match(answer.body.error, /Looks padded with zeros: pass the real full id \(git rev-parse <hex>\)/);
  }
  assert.deepEqual(w.oak.rows(), []);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
});

// ─── Moved and unpaired ──────────────────────────────────────────────────────

test('a queue whose home answers PROJECT_MOVED lands on the new home once; the refs and the rows follow after it answered', async () => {
  const w = world();
  w.ownQuince();
  w.oak.setRef('c-other', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, unverified: true });
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  const second = legacy(w, slice(w, w.s2.id, 'in_progress'));
  moveProject(w, 'quince', 'tin', 'elm');
  await w.oak.outbox.pass();
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
  assert.deepEqual(w.elm.writeIds(), [oakWrite(first), oakWrite(second)]);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 1, 'the old home was asked once');
  assert.equal(w.sent({ to: 'elm', path: PEER_PATHS.update_slice }).length, 2);
  assert.equal(w.oak.rows()[1].home_relay_id, IDS.elm);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
  assert.equal(w.oak.ref('c-other').homeRelayId, IDS.elm);
});

test('a new write after a move does not overtake the queue: the rows follow the refs to the new home and go out first', async () => {
  const w = world();
  w.ownQuince();
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  moveProject(w, 'quince', 'tin', 'elm');
  // The pre-read follows the move to elm: the rows go there with the refs.
  const second = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented'));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const writes = w.elm.writeIds();
  assert.equal(writes.length, 2);
  assert.equal(writes[0], oakWrite(first));
  assert.equal(w.elm.slice(w.quince.id, 's1').state, 'implemented');
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.home_relay_id]), [['applied', IDS.elm]]);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
});

for (const [label, failure] of [
  ['a 502', () => remoteRelayHttpError({ name: 'elm-test' }, 502, { ok: false, error: 'Bad gateway' })],
  ['no connection', () => new RemoteRelayError(CODES.offline, 'relay elm-test is not reachable (ECONNREFUSED)', { detail: 'ECONNREFUSED' })],
  ['a timeout', () => new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' })],
]) {
  test(`a new write whose move the new home does not confirm (${label} on the read there) answers PROJECT_HOME_OFFLINE and queues nothing; the queue stays under the old home and lands in order`, async () => {
    const w = world();
    w.ownQuince();
    const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
    moveProject(w, 'quince', 'tin', 'elm');
    // elm answers its identity, then not the read.
    w.before.push((record) => {
      if (record.to === 'elm' && record.path === PEER_PATHS.read_project) throw failure();
    });
    const second = await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress'));
    assertHomeOffline(second);
    assert.equal(second.body.details.homeRelayId, IDS.elm, 'the relay that did not answer');
    assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.home_relay_id]), [[first, IDS.tin]]);
    assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin);
    assert.equal(w.sent({ path: PEER_PATHS.update_slice }).length, 0);
    w.before.length = 0;
    await w.oak.outbox.pass();
    await w.oak.outbox.pass();
    assert.deepEqual(w.elm.writeIds(), [oakWrite(first)]);
    assert.deepEqual(w.oak.rows().map((row) => [row.state, row.home_relay_id]), [['applied', IDS.elm]]);
    assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
    assert.equal(w.elm.slice(w.quince.id, 's2').state, 'ready', 'the refused write never landed');
  });
}

test('a move that lands during a write\'s drain takes the own project to a relay not opened here; the write goes out after the queue', async () => {
  const w = world();
  w.ownQuince();
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  const next = legacy(w, slice(w, w.s2.id, 'in_progress'));
  let moved = false;
  w.before.push((record) => {
    if (record.to === 'tin' && record.path === PEER_PATHS.update_slice && !moved) {
      moved = true;
      moveProject(w, 'quince', 'tin', 'elm');
    }
  });
  const write = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented'));
  assert.equal(write.status, 200, JSON.stringify(write.body));
  const writes = w.elm.writeIds();
  assert.deepEqual(writes.slice(0, 2), [oakWrite(first), oakWrite(next)]);
  assert.equal(writes.length, 3);
  assert.equal(w.elm.slice(w.quince.id, 's1').state, 'implemented');
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
});

test('a moved queue whose new home does not answer stays with the old home; no ref follows', async () => {
  const w = world();
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  moveProject(w, 'quince', 'tin', 'elm');
  w.offline.add('elm');
  await w.oak.outbox.pass();
  const [row] = w.oak.rows();
  assert.deepEqual([row.state, row.home_relay_id], ['queued', IDS.tin]);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin);
});

test('a replay whose project moved to a relay with a read-only pairing is refused here; nothing goes there', async () => {
  const w = world({ permissions: { 'oak>elm': 'read' } });
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  moveProject(w, 'quince', 'tin', 'elm');
  await w.oak.outbox.pass();
  const [row] = w.oak.rows();
  assert.equal(row.state, 'refused');
  assert.equal(row.outcome.code, CODES.forbidden);
  assert.equal(w.sent({ to: 'elm' }).length, 0);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin);
  assert.equal(w.oak.told('c-b')[0].detail.rows[0].reason, 'this relay\'s pairing no longer allows it');
});

test('an unpaired home\'s rows are held; re-pairing with the same relay id resumes them', async () => {
  const w = world();
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  const entry = w.oak.entry('tin');
  w.oak.entries.splice(w.oak.entries.indexOf(entry), 1);
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['held', 'held']);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
  const read = await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id });
  assert.equal(read.body.code, CODES.unknown);
  w.oak.entries.push({ ...entry, id: 'r-tin-again' });
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
});

test('a downgrade to read and a deleted caller refuse a row here; nothing is sent', async () => {
  const w = world();
  w.ownQuince();
  w.ownQuince('c-other');
  legacy(w, slice(w, w.s1.id, 'in_progress'), { conversationId: 'c-other' });
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  w.oak.db.prepare(`UPDATE conversations SET status = 'deleted' WHERE id = ?`).run('c-other');
  w.oak.entry('tin').permission = 'read';
  await w.oak.outbox.pass();
  const rows = w.oak.rows();
  assert.deepEqual(rows.map((row) => [row.state, row.outcome.code]), [['refused', CODES.forbidden], ['refused', CODES.forbidden]]);
  assert.equal(w.sent({ to: 'tin', method: 'POST' }).length, 0);
  // The pairing allows it again: a gone caller's row is still refused.
  const z = world();
  z.ownQuince('c-other');
  legacy(z, slice(z, z.s1.id, 'in_progress'), { conversationId: 'c-other' });
  z.oak.db.prepare('DELETE FROM conversations WHERE id = ?').run('c-other');
  await z.oak.outbox.pass();
  assert.deepEqual(z.oak.rows().map((row) => [row.state, row.outcome.code]), [['refused', OUTBOX_CODES.callerGone]]);
  assert.equal(z.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
});

test('a 429 or no answer on replay keeps the row queued and stops that home for the pass', async () => {
  const w = world();
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  w.offline.add('tin');
  await w.oak.outbox.pass();
  w.offline.delete('tin');
  w.after.push((record, reply) => {
    if (record.path === PEER_PATHS.update_slice) Object.assign(reply, { status: 429, body: { ok: false, code: CODES.rateLimited, error: 'slow down' } });
  });
  await w.oak.outbox.pass();
  const rows = w.oak.rows();
  assert.deepEqual(rows.map((row) => [row.state, row.outcome, row.attempts]), [['queued', null, 2], ['queued', null, 0]]);
});

test('a 500 with a code on replay and on its same-id retry keeps the row queued and stops that home; the next answer applies it', async () => {
  const w = world();
  w.ownQuince();
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw remoteRelayHttpError({ name: 'tin-test' }, 500, { ok: false, code: CODES.internal, error: 'broken' });
  });
  await w.oak.outbox.pass();
  const sent = w.sent({ to: 'tin', path: PEER_PATHS.update_slice });
  assert.deepEqual(sent.map((row) => row.body.writeId), [first, first]);
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome, row.attempts]), [['queued', null, 1], ['queued', null, 0]]);
  assert.deepEqual(w.oak.told('c-b'), []);
  w.before.length = 0;
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'in_progress');
  assert.deepEqual(w.oak.told('c-b'), []);
});

// ─── Expiry ──────────────────────────────────────────────────────────────────

test('a row past 14 days is expired and never sent; a held one too; the caller is told', async () => {
  const w = world();
  w.ownQuince();
  const queued = legacy(w, slice(w, w.s1.id, 'in_progress'));
  w.clock.now += PROJECT_OUTBOX_LIMITS.keepMs + 1;
  await w.oak.outbox.pass();
  const [row] = w.oak.rows();
  assert.deepEqual([row.state, row.outcome.code], ['expired', OUTBOX_CODES.expired]);
  assert.equal(w.sent({ path: PEER_PATHS.update_slice }).length, 0);
  const [told] = w.oak.told('c-b');
  assert.deepEqual(told.detail.rows.map((entry) => [entry.writeId, entry.outcome, entry.reason]), [[queued, 'expired', 'it waited 14 days']]);

  const h = world();
  h.ownQuince();
  legacy(h, slice(h, h.s1.id, 'in_progress'));
  const entry = h.oak.entry('tin');
  h.oak.entries.splice(h.oak.entries.indexOf(entry), 1);
  await h.oak.outbox.pass();
  assert.equal(h.oak.rows()[0].state, 'held');
  h.clock.now += 15 * DAY;
  await h.oak.outbox.pass();
  assert.equal(h.oak.rows()[0].state, 'expired');
});

test('a queue that gives a row up and refuses another in one pass is told once', async () => {
  const w = world();
  w.ownQuince();
  const old = legacy(w, slice(w, w.s1.id, 'in_progress'));
  w.clock.now += 10 * DAY;
  const late = legacy(w, slice(w, w.s2.id, 'in_progress'));
  const tin = w.tin.parts.service();
  tin.setSliceState(owner, w.quince.id, w.s2.id, { state: 'dropped', note: 'not this year' });
  w.clock.now += 5 * DAY;
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['expired', 'refused']);
  const told = w.oak.told('c-b');
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((row) => [row.writeId, row.outcome]), [[old, 'expired'], [late, 'refused']]);
});

test('a home that fails in a pass does not get another home\'s given-up rows told twice', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { now: Date.parse('2026-12-01T10:00:00.000Z') };
  const told = [];
  const outbox = createProjectOutbox({
    db, now: () => clock.now, setTimer: () => ({}), clearTimer: () => {}, logger: quiet,
    relayEvents: () => ({ recordProjectOutbox: (event) => told.push(event) }),
  });
  const add = (home, projectId, writeId) => outbox.enqueue({ home, projectId, writeId, action: 'update_slice', body: { args: {} }, conversationId: 'c-b' });
  add(IDS.elm, 'prj_h', 'w-h1');
  clock.now += PROJECT_OUTBOX_LIMITS.keepMs + 1;
  add(IDS.tin, 'prj_q', 'w-q1');
  add(IDS.elm, 'prj_l', 'w-l1');
  add(IDS.elm, 'prj_h', 'w-h2');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  outbox.setReplayer({
    replay: async (row) => {
      // tin's answer breaks the pass for tin; elm is still busy then.
      if (row.home_relay_id === IDS.tin) return { applied: true, status: 200, get done() { throw new Error('broken'); } };
      if (row.write_id === 'w-l1') await gate;
      return { applied: true, status: 200, done: [] };
    },
  });
  const pass = outbox.pass();
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  release();
  await pass;
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(told.map((event) => [event.detail.projectId, event.detail.rows.map((row) => [row.writeId, row.outcome])]), [['prj_h', [['w-h1', 'expired'], ['w-h2', 'applied']]]]);
});

test('a new project\'s queue is told by its key alone', async () => {
  const w = world({ levels: { oak: { projects: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  // An older OAR queued the create under the project's key.
  legacy(w, { project: 'walnut', create: true, name: 'Walnut Grove' }, { action: 'update_project', projectId: 'key:walnut', rights: ['projects'], maybeSent: true });
  assert.equal(w.oak.rows()[0].project_id, 'key:walnut');
  // Its key was taken there meanwhile: the replay is refused.
  w.tin.parts.service().createProject(owner, { key: 'walnut', name: 'Another Walnut' });
  await w.oak.outbox.pass();
  assert.equal(w.oak.rows()[0].state, 'refused');
  const [told] = w.oak.told('c-b');
  assert.deepEqual([told.detail.projectId, told.detail.projectKey], [null, 'walnut']);
  const line = buildRelayEventMessageText([told]);
  assert.match(line, /queued for project "walnut" on relay "tin-test"/);
  assert.doesNotMatch(line, /key:/);
  // The line says the same for a queue id kept as it was.
  const kept = buildRelayEventMessageText([{ ...told, detail: { ...told.detail, projectId: 'key:walnut', projectKey: null } }]);
  assert.match(kept, /queued for project "walnut" on relay "tin-test"/);
});

// ─── No card, no count ───────────────────────────────────────────────────────

test('a replay raises no card and is not counted by the rate limit', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  // Rows an older OAR left: one with the rights granted for it, a minute's
  // worth of others.
  legacy(w, { project: w.quince.id, slice: 's1', notes: 'one' }, { sliceRow: w.s1, rights: ['slices'], maybeSent: true });
  for (let index = 1; index < REMOTE_RELAY_LIMITS.writesPerMinute; index += 1) {
    legacy(w, slice(w, index % 2 ? w.s1.id : w.s2.id, index % 2 ? 'in_progress' : 'ready'));
  }
  const cards = w.oak.rightCards.length;
  const approvals = w.oak.approvals.length;
  w.clock.now += 61_000;
  await w.oak.outbox.pass();
  assert.equal(w.oak.rows().filter((row) => row.state === 'queued').length, 0);
  assert.equal(w.oak.rightCards.length, cards);
  assert.equal(w.oak.approvals.length, approvals);
  // A full minute's budget is still there.
  for (let index = 0; index < REMOTE_RELAY_LIMITS.writesPerMinute; index += 1) {
    const answer = await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress'));
    assert.notEqual(answer.status, 429, `write ${index + 1}`);
  }
});

// ─── The pieces ──────────────────────────────────────────────────────────────

test('a failure is unsent only before a connection, unsure after a send, moving for a project that moves; answers are none', () => {
  const offline = (detail) => new RemoteRelayError(CODES.offline, 'x', { detail });
  assert.equal(outboxFailure(offline('ECONNREFUSED')), 'unsent');
  assert.equal(outboxFailure(offline('ENOTFOUND')), 'unsent');
  assert.equal(outboxFailure(offline('timed out after 15 s')), 'unsure');
  assert.equal(outboxFailure(offline('ECONNRESET')), 'unsure');
  for (const status of [502, 503, 504]) assert.equal(outboxFailure(remoteRelayHttpError({ name: 'x' }, status, { ok: false })), 'unsure', String(status));
  assert.equal(outboxFailure(remoteRelayHttpError({ name: 'x' }, 503, { ok: false, code: E.moving })), 'moving');
  for (const status of [400, 403, 404, 409, 429, 500]) assert.equal(outboxFailure(remoteRelayHttpError({ name: 'x' }, status, { ok: false, code: 'X' })), null, String(status));
  assert.equal(outboxFailure(new Error('plain')), null);
  assert.equal(outboxReason('SOMETHING_NEW'), null);
  assert.equal(outboxReason(CODES.projectHomeOutdated), 'that relay runs an older OAR that does not check its version');
  assert.equal(outboxReason(E.claimed), 'another session holds the slice');
});

test('a row refused earlier in a queue is told once when the queue fails later in the same pass', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const told = [];
  let clock = Date.parse(AT);
  const outbox = createProjectOutbox({
    db,
    relayEvents: () => ({ recordProjectOutbox: (entry) => told.push(entry) }),
    now: () => clock,
    setTimer: () => ({}),
    clearTimer: () => {},
    logger: quiet,
  });
  // w-q0 is past its time, w-q1 is refused; the answer for w-q2 is not one
  // the queue can read.
  outbox.setReplayer({
    replay: async (row) => (row.write_id === 'w-q1' ? { applied: false, status: 409, code: E.transition } : null),
    relayName: () => 'tin-test',
  });
  const add = (writeId) => outbox.enqueue({ home: IDS.tin, projectId: 'prj_q', writeId, action: 'update_slice', body: { args: {}, sliceId: 'slc_a' }, conversationId: 'c-b' });
  add('w-q0');
  clock += PROJECT_OUTBOX_LIMITS.keepMs;
  add('w-q1');
  add('w-q2');
  clock += 1000;
  await outbox.pass();
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((row) => [row.writeId, row.outcome]), [['w-q0', 'expired'], ['w-q1', 'refused']]);
  await outbox.pass();
  assert.equal(told.length, 1, 'told once, not again on the next pass');
});

test('telling a fate that throws ends no pass: the other queues are told and settled', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const tried = [];
  const warned = [];
  const outbox = createProjectOutbox({
    db,
    relayEvents: () => ({
      recordProjectOutbox: (entry) => {
        tried.push(entry.detail.projectId);
        if (entry.detail.projectId === 'prj_a') throw Object.assign(new Error('the event store is gone'), { code: 'SQLITE_BUSY' });
      },
    }),
    now: () => Date.parse(AT),
    setTimer: () => ({}),
    clearTimer: () => {},
    logger: { log() {}, warn: (line) => warned.push(String(line)) },
  });
  outbox.setReplayer({ replay: async () => ({ applied: false, status: 409, code: E.transition }), relayName: () => 'tin-test' });
  for (const projectId of ['prj_a', 'prj_b']) {
    outbox.enqueue({ home: IDS.tin, projectId, writeId: `w-${projectId}`, action: 'update_slice', body: { args: {}, sliceId: 'slc_a' }, conversationId: 'c-b' });
  }
  await outbox.pass();
  assert.deepEqual(tried.sort(), ['prj_a', 'prj_b']);
  const states = db.prepare('SELECT write_id, state FROM project_outbox ORDER BY seq').all().map((row) => [row.write_id, row.state]);
  assert.deepEqual(states, [['w-prj_a', 'refused'], ['w-prj_b', 'refused']]);
  assert.equal(warned.filter((line) => line.includes('not told') && line.includes('SQLITE_BUSY')).length, 1, warned.join('\n'));
});

test('the sweep arms only while rows wait, and a kick runs a pass soon', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const timers = [];
  const outbox = createProjectOutbox({ db, setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; }, clearTimer: () => {}, logger: quiet });
  const replayed = [];
  outbox.setReplayer({ replay: async (row) => { replayed.push(row.write_id); return { applied: true, status: 200, done: [] }; } });
  outbox.start();
  assert.deepEqual(timers, [], 'nothing waits: no timer');
  outbox.enqueue({ home: IDS.tin, projectId: 'prj_q', writeId: 'w-1', action: 'update_slice', body: { args: {} }, conversationId: 'c-b' });
  assert.deepEqual(timers.map((timer) => timer.ms), [PROJECT_OUTBOX_LIMITS.passMs]);
  outbox.kick();
  assert.deepEqual(timers.map((timer) => timer.ms), [PROJECT_OUTBOX_LIMITS.passMs, 0]);
  timers[1].fn();
  await outbox.pass();
  assert.deepEqual(replayed, ['w-1']);
  outbox.stop();

  // Rows a restart left waiting: start() arms the sweep and kicks at once.
  const booted = [];
  const again = createProjectOutbox({ db, setTimer: (fn, ms) => { booted.push(ms); return {}; }, clearTimer: () => {}, logger: quiet });
  db.prepare(`UPDATE project_outbox SET state = 'queued'`).run();
  again.start();
  assert.deepEqual(booted, [0, PROJECT_OUTBOX_LIMITS.passMs]);
});

// ─── The move sweep at the end of a pass ─────────────────────────────────────

function sweepOutbox(warned = []) {
  const db = new Database(':memory:');
  applySchema(db);
  const outbox = createProjectOutbox({ db, setTimer: () => ({}), clearTimer: () => {}, logger: { log() {}, warn: (line) => warned.push(String(line)) } });
  outbox.setReplayer({ replay: async () => ({ applied: true, status: 200, done: [] }) });
  const add = (writeId) => outbox.enqueue({ home: IDS.tin, projectId: 'prj_q', writeId, action: 'update_slice', body: { args: {} }, conversationId: 'c-b' });
  return { outbox, add };
}

test('a move sweep that throws before its first await ends no pass, and a drain still runs the rows', async () => {
  const warned = [];
  const { outbox, add } = sweepOutbox(warned);
  outbox.setMover({ open: () => true, sweep: () => { throw Object.assign(new Error('broken'), { code: 'SWEEP_BROKE' }); } });
  await outbox.pass();
  assert.equal(warned.filter((line) => line.includes('move sweep failed: SWEEP_BROKE')).length, 1, warned.join('\n'));
  add('w-1');
  assert.equal(await outbox.drain(IDS.tin, 'prj_q'), true);
  assert.equal(outbox.waiting(IDS.tin, 'prj_q'), 0);
});

test('a drain waits for the rows, not for a move-status a hanging peer holds up', async () => {
  const { outbox, add } = sweepOutbox();
  let release;
  const hang = new Promise((resolve) => { release = resolve; });
  let sweeps = 0;
  outbox.setMover({ open: () => true, sweep: async () => { sweeps += 1; await hang; } });
  const late = () => new Promise((resolve) => { setTimeout(() => resolve('late'), 1000); });
  // No pass runs: the drain's own pass delivers the row, its sweep hangs.
  add('w-1');
  assert.equal(await Promise.race([outbox.drain(IDS.tin, 'prj_q', 60_000), late()]), true);
  assert.equal(outbox.waiting(IDS.tin, 'prj_q'), 0);
  // The sweep still hangs: the next drain's rows run beside it.
  add('w-2');
  assert.equal(await Promise.race([outbox.drain(IDS.tin, 'prj_q', 60_000), late()]), true);
  assert.equal(outbox.waiting(IDS.tin, 'prj_q'), 0);
  assert.equal(sweeps, 1, 'one sweep at a time');
  // A whole pass still ends after its sweep.
  let ended = false;
  const whole = outbox.pass().then(() => { ended = true; });
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ended, false);
  release();
  await whole;
  assert.equal(ended, true);
});

test('update_project with a repository proposal whose answer is lost never waits in the queue: the outcome is unknown, read and retry', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  w.lose(PEER_PATHS.update_project);
  const answer = await w.oak.run('update_project', { project: w.quince.id, milestones: { add: [{ key: 'm3', title: 'Harvest' }] }, repo: 'https://example.com/quince.git', branch: 'main' });
  assertHomeOffline(answer, { unknown: w.sent({ path: PEER_PATHS.update_project })[0].body.writeId });
  assert.deepEqual(w.oak.rows(), []);
  // The home did file it; only its answer was lost.
  assert.equal(w.tin.parts.service().readProject(w.quince.id, { historyLimit: 0 }).project.repoProposal.url, 'https://example.com/quince.git');
  // Without a proposal the same loss does not wait either.
  const plain = await w.oak.run('update_project', { project: w.quince.id, milestones: { add: [{ key: 'm4', title: 'Storing' }] } });
  assertHomeOffline(plain, { unknown: w.sent({ path: PEER_PATHS.update_project }).at(-1).body.writeId });
  assert.deepEqual(w.oak.rows(), []);
});

test('a new project with a proposal whose answer is lost is not queued either', async () => {
  const w = world({ levels: { oak: { projects: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  w.lose(PEER_PATHS.update_project);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'walnut', create: true, name: 'Walnut', repo: 'https://example.com/walnut.git', branch: 'main' });
  assertHomeOffline(answer, { unknown: w.sent({ path: PEER_PATHS.update_project })[0].body.writeId });
  assert.deepEqual(w.oak.rows(), []);
});

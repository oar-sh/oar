// The three relays of the project move tests, in one process: tin keeps
// "quince", elm is where it moves, oak verifies. project-move.test.mjs and
// project-move-offer.test.mjs share them.

import assert from 'node:assert/strict';

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS,
  REMOTE_RELAY_PROJECT_RECHECK_PATHS as RECHECK_PATHS,
} from '../../shared/remote-relay-contract.mjs';
import { schemaDatabase } from './schema-template-test-harness.mjs';
import { PROJECT_MOVE_OFFERS_TABLE } from '../migrations/0049-project-move-offers.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { PROJECTS_WITH_OFFERS, PROJECT_MOVE_PATHS, createProjectMove } from './project-move.mjs';
import { createProjectParts, createProjectTool } from './project-tool.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import { RemoteRelayError, remoteRelayHttpError } from './remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { createSessionProjectRefs } from './session-project-ref.mjs';

// ─── Fixtures: three relays in one process ──────────────────────────────────
//
// tin keeps "quince" (m1: s1 implemented, s2 ready, a link, a group and a
// pending verification); elm is where it moves; oak is a third relay whose
// session c-b verifies on tin. A call between relays goes through the real
// dispatcher on both sides; `w.before` and `w.after` hooks inject faults
// before the other relay sees a request, or after it answered.
//
// Each relay's identity is this OAR's. world() stands for relays that
// import a moved project at once, without the offers table, as an OAR before
// 0049 does: the table is dropped and the parts take importsAtOnceForTests.
// atOnce false builds the parts as the server does: this OAR without the
// table refuses the import. world({ offers: true }) keeps the table: a move
// then waits for the person's Accept on its card (`w.answer`). A test of an
// older OAR lowers that relay's identity itself.

export const NAMES = ['tin', 'oak', 'elm'];
export const IDS = Object.fromEntries(NAMES.map((name) => [name, `relay-${name}-id`]));
export const AT = '2026-12-01T08:00:00.000Z';
export const COMMIT = 'a'.repeat(40);
export const REPO = { url: 'https://example.test/quince.git', branch: 'main' };
export const owner = { kind: 'person' };
export const quiet = { log() {}, warn() {} };
export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const PATHS = { ...REMOTE_RELAY_PROJECT_PEER_PATHS, ...RECHECK_PATHS, ...PROJECT_MOVE_PATHS };
export const IMPORT = PROJECT_MOVE_PATHS.import_project;
export const STATUS = PROJECT_MOVE_PATHS.move_status;

export function addConversation(db, id, workspace = '/home/dev/work') {
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, configured_workspace_root_path) VALUES (?, ?, ?, ?, ?)').run(id, id, AT, AT, workspace);
}

export function sessionToken(conversationId) {
  return tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId });
}

// Answers that did not come from an OAR handler: a proxy's page, a bare
// status, an older OAR's page for a path it lacks, a timeout.
export function pageError(status, page = '') {
  const code = status === 404 ? CODES.notFound : `${CODES.httpPrefix}${status}`;
  return new RemoteRelayError(code, `answered HTTP ${status}`, { status, remoteText: page || null });
}
export const expressMissing = (path) => pageError(404, `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot POST ${path}</pre>\n</body>\n</html>`);
export const timedOut = () => new RemoteRelayError(CODES.offline, 'the relay did not answer in time', { detail: 'TimeoutError' });
export const refusedConnection = () => new RemoteRelayError(CODES.offline, 'not reachable (ECONNREFUSED)', { detail: 'ECONNREFUSED' });

export function makeRelay(w, name, { offers = false, atOnce = !offers } = {}) {
  const db = schemaDatabase();
  if (!offers) db.exec(`DROP TABLE ${PROJECT_MOVE_OFFERS_TABLE}`);
  const relay = { name, db, logs: [], audits: [], inbound: true };
  const logger = { log: (line) => relay.logs.push(String(line)), warn: (line) => relay.logs.push(String(line)) };
  relay.parts = createProjectParts({
    db,
    selfRelayId: () => IDS[name],
    checker: { async checkCommit() { const next = w.results.length > 1 ? w.results.shift() : w.results[0]; return { result: next, ...(next === 'pending' ? { reason: 'ref_missing' } : {}), remote: 'origin', ref: 'refs/remotes/origin/main', checkedAt: new Date(w.clock.now).toISOString() }; } },
    now: () => w.clock.now,
    logger,
    ...(atOnce ? { importsAtOnceForTests: true } : {}),
  });
  relay.entries = NAMES.filter((other) => other !== name).map((other) => ({
    id: `r-${other}`, relayId: IDS[other], name: `${other}-test`, url: `https://${other}.example.test`, permission: 'full', epoch: 0,
  }));
  relay.entry = (other) => relay.entries.find((entry) => entry.relayId === IDS[other]);
  relay.identity = { relayId: IDS[name], name: `${name}-test`, version: '0.9.40', remoteRelays: { protocol: 1, inbound: true, projects: PROJECTS_WITH_OFFERS } };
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
    // Every relay open to every session, unless a test names the open ones:
    // `relay.opened` (`${conversationId}|${entryId}`, a mention) and
    // `relay.contacts` (`${conversationId}|${relayId}`, that relay wrote to it).
    repository: {
      hasUnlock: (conversationId, id) => !relay.opened || relay.opened.has(`${conversationId}|${id}`),
      hasContactFrom: (conversationId, relayId) => !!relay.contacts?.has(`${conversationId}|${relayId}`),
      getConversationOrigin: () => null,
      listActiveLocalSessions: () => [],
    },
    db,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'worker', provider: 'claude', mode: 'agent', hops: 0, origins: [] }),
    requestApproval: async (request) => (w.approve ? w.approve(request) : true),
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

export function world({ offers = false, atOnce = !offers } = {}) {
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
  for (const name of NAMES) w[name] = makeRelay(w, name, { offers, atOnce });
  // The person's Accept or Refuse on a relay's card.
  w.answer = (name, moveId, decision, note = '') => w[name].parts.move().answerOffer({ moveId, decision, note });
  w.offers = (name) => w[name].db.prepare(`SELECT * FROM ${PROJECT_MOVE_OFFERS_TABLE} ORDER BY created_at, move_id`).all();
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

export const refusal = (code, more = {}) => (error) => {
  assert.equal(error.code, code, `${error.code}: ${error.message}`);
  for (const [name, value] of Object.entries(more)) assert.deepEqual(error.details?.[name], value, name);
  return true;
};

// The project takes writes on tin again, and nothing of it is on elm.
let again = 0;
export function assertStayed(w) {
  assert.equal(w.tin.service().readProject('quince').project.moving, false);
  w.tin.service().addSlice(owner, 'quince', { milestone: 'm1', key: `again-${++again}`, title: 'Again' });
  assert.equal(w.elm.count('projects', w.quince.id), 0);
  assert.equal(w.elm.count('project_slices', w.quince.id), 0);
}

export function assertMoved(w) {
  assert.throws(() => w.tin.service().readProject('quince'), refusal(E.moved, { homeRelayId: IDS.elm }));
  for (const table of ['projects', 'project_milestones', 'project_slices', 'project_links', 'project_groups', 'project_history', 'project_verifications']) {
    assert.equal(w.tin.count(table, w.quince.id), 0, `${table} on tin`);
  }
  const there = w.elm.service().readProject('quince');
  assert.equal(there.project.id, w.quince.id);
  assert.equal(there.project.moving, false);
}

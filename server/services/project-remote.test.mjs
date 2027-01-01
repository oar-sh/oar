import test from 'node:test';
import assert from 'node:assert/strict';

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_PROJECT_PEER_PATHS as PEER_PATHS,
} from '../../shared/remote-relay-contract.mjs';
import { schemaDatabase } from './schema-template-test-harness.mjs';
import { GROUP_LINKS_TABLE } from '../migrations/0068-project-group-links.mjs';
import { createAgentRightsService } from './agent-rights-service.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { pausedBootstrapRefusal } from './project-pause-hold.mjs';
import { RULES_UNREAD_BLOCK } from './project-rules.mjs';
import { PEER_HANDLER_PERMISSION, createProjectPeer, peerActionPermission } from './project-peer.mjs';
import { createProjectActivityHandlers } from './project-activity.mjs';
import { createProjectClaimRelease } from './project-claim-release.mjs';
import { createProjectMove } from './project-move.mjs';
import { createProjectRecheck } from './project-recheck.mjs';
import { createProjectReopenHandlers } from './project-reopen-notice.mjs';
import { createProjectParts } from './project-tool.mjs';
import { PROJECTS_CAPABILITY, PROJECTS_WITH_SLICE_TARGET, PROJECTS_WITH_VERSIONS } from './project-remote.mjs';
import { USAGE_LINK_UNCHECKED, USAGE_WARNING_KIND, uncheckedUsageLinks } from './project-usage-links.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import { RemoteRelayError, remoteRelayHttpError } from './remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { markRemoteRelayLoopbackRequest } from './remote-relay-inbound.mjs';

// ─── Fixtures: four relays in one process ───────────────────────────────────
//
// tin-test keeps the projects, oak-test's sessions call it, elm-test is where
// a project moves, pine-test runs an OAR without the tracker. Every relay is
// paired with every other one; a call between them goes through the real
// dispatcher on both sides, the home's side with the caller's peer key.

const NAMES = ['tin', 'oak', 'elm', 'pine'];
const IDS = Object.fromEntries(NAMES.map((name) => [name, `relay-${name}-id`]));
const AT = '2026-12-01T08:00:00.000Z';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const PROJECT_NAME = 'Quince Orchard';

function addConversation(db, id) {
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, AT, AT);
}

function sessionToken(conversationId) {
  return tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId });
}

function makeRelay(w, name) {
  const db = schemaDatabase();
  const parts = createProjectParts({
    db,
    selfRelayId: () => IDS[name],
    checker: { async checkCommit() { return { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: AT }; } },
    logger: quiet,
  });
  const relay = {
    name,
    db,
    parts,
    logs: [],
    events: [],
    approvals: [],
    rightCards: [],
    localCalls: [],
    unlocks: new Set(),
    callers: new Map(),
    inbound: true,
    old: name === 'pine',
  };
  const grants = new Set();
  let levels = { ...(w.options.levels?.[name] || {}) };
  const rightAnswer = w.options.rightAnswer?.[name] || { approved: true, scope: 'once' };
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
      return rightAnswer;
    },
  });
  relay.entries = NAMES.filter((other) => other !== name).map((other) => ({
    id: `r-${other}`,
    relayId: IDS[other],
    name: `${other}-test`,
    url: `https://${other}.example.test`,
    permission: w.options.permissions?.[`${name}>${other}`] || 'full',
    epoch: 0,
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
    selfIdentity: () => ({
      relayId: IDS[name],
      name: `${name}-test`,
      version: '0.9.40',
      remoteRelays: { protocol: 1, inbound: true, ...(relay.old ? {} : { projects: 1 }) },
    }),
    selfName: () => `${name}-test`,
    instanceId: () => IDS[name],
    agentRights,
  };
  let uuid = 0;
  relay.dispatcher = createRemoteRelayDispatcher({
    registry: relay.registry,
    client: { request: (entry, method, path, opts = {}) => w.route(name, entry, method, path, opts) },
    // This relay's own routes: a catalogue to read, and every write recorded
    // and left unanswered.
    localClient: {
      request: async (target, method, path, opts = {}) => {
        if (method === 'GET' && path === '/api/status') return { version: '0.9.40', platform: 'linux', supportedRelayModes: ['agent'], defaultRelayMode: 'agent', workspaceRootPath: '/home/dev/work' };
        if (method === 'GET' && path === '/api/models') return { models: ['claude-sonnet-5'], defaultModel: 'claude-sonnet-5', providersByModel: { 'claude-sonnet-5': ['claude'] } };
        if (method === 'GET' && path === '/api/settings/claude') return { configured: true, enabled: true, model: 'claude-sonnet-5', models: ['claude-sonnet-5'], availableModels: [] };
        if (method === 'GET') throw remoteRelayHttpError(target, 404, { ok: false, error: 'Not found' });
        relay.localCalls.push({ method, path, body: opts.body ?? null });
        if (relay.localBootstrap && method === 'POST' && path === '/api/conversation/bootstrap') return relay.localBootstrap(target, opts.body ?? {});
        throw new RemoteRelayError(CODES.offline, 'this relay\'s own routes are not part of this test');
      },
    },
    getAgentSessionsSettings: () => ({ enabled: true }),
    repository: {
      hasUnlock: (conversationId, entryId) => relay.unlocks.has(`${conversationId}\n${entryId}`),
      hasContactFrom: () => false,
      getConversationOrigin: () => null,
      listActiveLocalSessions: () => [],
    },
    db,
    getCallerContext: async (conversationId) => ({
      conversationId, title: 'planner', provider: 'claude', model: 'claude-sonnet-5', mode: 'agent', processingRowId: 'q-1', userMessageId: 'q-1', hops: 0, origins: [],
      ...(relay.callers.get(conversationId) || {}),
    }),
    requestApproval: async (request) => { relay.approvals.push(request); return true; },
    now: () => w.clock.now,
    logger: { log: (line) => relay.logs.push(String(line)), warn: (line) => relay.logs.push(String(line)) },
    emitStatusEvent: (event) => relay.events.push(event),
    randomUUID: () => `${name}-write-${++uuid}`,
    projects: parts,
  });
  relay.unlock = (conversationId, other) => relay.unlocks.add(`${conversationId}\n${relay.entry(other).id}`);
  relay.run = (action, args = {}, { conversationId = 'c-b', req } = {}) => relay.dispatcher.dispatch({
    conversationId, action, args, req: req === undefined ? sessionToken(conversationId) : req,
  });
  relay.setRef = (conversationId, ref) => db.prepare('UPDATE conversations SET project_ref_json = ? WHERE id = ?')
    .run(ref ? JSON.stringify({ setAt: AT, sliceId: null, ...ref }) : null, conversationId);
  relay.ref = (conversationId) => {
    const raw = db.prepare('SELECT project_ref_json AS ref FROM conversations WHERE id = ?').get(conversationId)?.ref;
    if (!raw) return null;
    const { setAt: _setAt, ...ref } = JSON.parse(raw);
    return ref;
  };
  relay.history = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  relay.lastActor = () => JSON.parse(db.prepare('SELECT actor_json FROM project_history ORDER BY rowid DESC LIMIT 1').get().actor_json);
  relay.project = (key) => db.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  relay.slice = (projectId, key) => db.prepare('SELECT * FROM project_slices WHERE project_id = ? AND key = ?').get(projectId, key);
  relay.conversations = () => db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  // A peer call straight to this relay's tracker routes, as `from` with its key.
  relay.peer = (action, body, { from = 'oak', principal } = {}) => relay.dispatcher.projectPeer({
    action,
    req: tagPrincipal({ headers: {}, body: structuredClone(body) }, principal || peerPrincipal(relay.entry(from))),
    inbound: { inboundEnabled: () => relay.inbound },
  });
  return relay;
}

/**
 * The world: `tin` keeps "quince" (milestone m1: s1 planned, s2 ready) and
 * "plum"; `elm` keeps "larch". oak has sessions c-b, c-none, c-all and
 * c-other. Every call between relays is in `log`.
 */
function world(options = {}) {
  const w = {
    options,
    clock: { now: Date.parse('2026-12-01T10:00:00.000Z') },
    log: [],
    offline: new Set(),
    before: [],
    after: [],
    // The homes never call out in these tests.
    noOutbound: new Set(['tin', 'elm', 'pine']),
  };
  w.route = async (from, entry, method, path, opts) => {
    const to = NAMES.find((name) => IDS[name] === entry?.relayId);
    const record = { from, to, method, path, body: opts.body ?? null, hops: opts.hops, timeoutMs: opts.timeoutMs ?? null };
    w.log.push(record);
    if (w.noOutbound.has(from)) throw new Error(`${from} must not call another relay`);
    for (const hook of w.before) await hook(record);
    if (!to || w.offline.has(to)) throw new RemoteRelayError(CODES.offline, `relay ${entry?.name} did not answer`);
    const target = w[to];
    if (method === 'GET' && path === '/api/relay/identity') return target.registry.selfIdentity();
    if (target.sessionRoute && path.startsWith('/api/')) return target.sessionRoute(method, path, opts);
    const action = Object.keys(PEER_PATHS).find((key) => PEER_PATHS[key] === path);
    if (method !== 'POST' || !action || target.old) throw remoteRelayHttpError(entry, 404, { ok: false, error: 'Not found' });
    const calling = target.entry(from) || { id: `r-ghost-${from}`, relayId: IDS[from], name: `${from}-test`, epoch: 0 };
    const reply = await target.dispatcher.projectPeer({
      action,
      req: tagPrincipal({ headers: {}, body: structuredClone(opts.body ?? {}) }, peerPrincipal(calling)),
      inbound: { inboundEnabled: () => target.inbound },
    });
    for (const hook of w.after) await hook(record, reply);
    if (reply.status !== 200) throw remoteRelayHttpError(entry, reply.status, reply.body);
    return reply.body;
  };
  for (const name of NAMES) w[name] = makeRelay(w, name);
  const tinService = w.tin.parts.service();
  tinService.createProject(owner, { key: 'quince', name: PROJECT_NAME, goal: 'Fruit by the wall' });
  tinService.addMilestone(owner, 'quince', { key: 'm1', title: 'Planting' });
  tinService.addSlice(owner, 'quince', { milestone: 'm1', key: 's1', title: 'Holes' });
  tinService.addSlice(owner, 'quince', { milestone: 'm1', key: 's2', title: 'Saplings', state: 'ready' });
  tinService.createProject(owner, { key: 'plum', name: 'Plum Row' });
  tinService.addMilestone(owner, 'plum', { key: 'm1', title: 'Rows' });
  tinService.addSlice(owner, 'plum', { milestone: 'm1', key: 's1', title: 'Stakes' });
  w.elm.parts.service().createProject(owner, { key: 'larch', name: 'Larch Hedge' });
  for (const id of ['c-b', 'c-none', 'c-all', 'c-other']) addConversation(w.oak.db, id);
  w.quince = w.tin.project('quince');
  w.plum = w.tin.project('plum');
  w.s1 = w.tin.slice(w.quince.id, 's1');
  w.s2 = w.tin.slice(w.quince.id, 's2');
  w.sent = (filter = {}) => w.log.filter((row) => Object.entries(filter).every(([key, value]) => row[key] === value));
  return w;
}

// c-b's own project: quince on tin (slice s1).
function ownQuince(w, conversationId = 'c-b') {
  w.oak.setRef(conversationId, { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
}

const PROJECT_TABLES = ['projects', 'project_milestones', 'project_slices', 'project_links', 'project_groups'];

// The project `key` leaves `from` for `to`: `from` keeps a redirect; `to`
// gets the rows with the same ids (none with copy: false).
function moveProject(w, key, from, to, { copy = true, toId = IDS[to] } = {}) {
  const src = w[from].db;
  const project = src.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  const column = (table) => (table === 'projects' ? 'id' : 'project_id');
  if (copy) {
    for (const table of PROJECT_TABLES) {
      for (const row of src.prepare(`SELECT * FROM ${table} WHERE ${column(table)} = ?`).all(project.id)) {
        const names = Object.keys(row);
        w[to].db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((name) => row[name]));
      }
    }
  }
  src.pragma('foreign_keys = OFF');
  for (const table of [...PROJECT_TABLES, 'project_history', 'project_write_results', 'project_verifications'].reverse()) {
    src.prepare(`DELETE FROM ${table} WHERE ${column(table)} = ?`).run(project.id);
  }
  src.pragma('foreign_keys = ON');
  src.prepare('INSERT INTO project_redirects (id, key, home_relay_id, moved_at) VALUES (?, ?, ?, ?)').run(project.id, project.key, toId, AT);
  return project;
}

function peerWrite(w, overrides = {}) {
  return {
    args: { project: w.quince.id, slice: 's1', notes: 'dig deeper' },
    writeId: 'w-1',
    projectRightsAllowed: ['slices'],
    origin: { relayId: IDS.oak, relayName: 'oak-test', conversationId: 'c-b', lineage: [{ relayId: IDS.oak, conversationId: 'c-b' }] },
    ...overrides,
  };
}

// ─── The home: a current pairing's key before anything is looked up ─────────

test('the home refuses every key but a current pairing\'s, and a closed inbound switch, before any lookup', async () => {
  const w = world();
  let lookups = 0;
  const service = w.tin.parts.service;
  w.tin.parts.service = () => { lookups += 1; return service(); };
  const oakEntry = w.tin.entry('oak');
  const cases = [
    ['an unpaired relay', peerPrincipal({ id: 'r-ghost', relayId: 'relay-ghost-id', name: 'ghost-test', epoch: 0 })],
    ['a stale key epoch', peerPrincipal({ ...oakEntry, epoch: 1 })],
    ['a key naming another relay id', peerPrincipal({ ...oakEntry, relayId: IDS.elm })],
    ['a retired key', { ...peerPrincipal(oakEntry), retired: true }],
    ['an agent token', { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId: 'c-b' }],
    ['the owner token', { kind: 'owner' }],
  ];
  for (const action of ['read_project', 'update_slice']) {
    for (const [what, principal] of cases) {
      const answer = await w.tin.peer(action, peerWrite(w), { principal });
      assert.equal(answer.status, 403, `${action}: ${what}`);
      assert.equal(answer.body.code, CODES.peerKeyRequired, `${action}: ${what}`);
    }
  }
  oakEntry.identityHold = { reason: 'changed' };
  assert.equal((await w.tin.peer('read_project', peerWrite(w))).body.code, CODES.peerKeyRequired, 'a held pairing');
  delete oakEntry.identityHold;
  const gone = w.tin.entries.splice(w.tin.entries.indexOf(oakEntry), 1);
  assert.equal((await w.tin.peer('read_project', peerWrite(w), { principal: peerPrincipal(oakEntry) })).body.code, CODES.peerKeyRequired, 'a gone pairing');
  w.tin.entries.push(...gone);
  w.tin.inbound = false;
  const closed = await w.tin.peer('update_slice', peerWrite(w));
  assert.equal(closed.status, 403);
  assert.equal(closed.body.code, CODES.inboundDisabled);
  assert.equal(lookups, 0);
  w.tin.inbound = true;
  const open = await w.tin.peer('read_project', peerWrite(w));
  assert.equal(open.status, 200);
  assert.ok(lookups >= 1, 'only an accepted key reads (its warnings read the service too)');
});

test('the home checks the arguments again, and a write needs its write id, a list of rights and the calling session', async () => {
  const w = world();
  const before = w.tin.history();
  const cases = [
    [{ args: { project: w.quince.id, slice: 's1', state: 'nowhere' } }, CODES.invalidInput],
    [{ writeId: undefined }, E.invalid],
    [{ writeId: 'has space' }, E.invalid],
    [{ writeId: 'x'.repeat(121) }, E.invalid],
    // The owner path's namespace (`<relay>:owner:<sent>`) is not an agent's.
    [{ writeId: 'owner:5f0c' }, E.invalid],
    [{ projectRightsAllowed: 'slices' }, E.invalid],
    [{ projectRightsAllowed: { slices: true } }, E.invalid],
    [{ origin: { relayId: IDS.oak } }, E.invalid],
  ];
  for (const [overrides, code] of cases) {
    const answer = await w.tin.peer('update_slice', peerWrite(w, overrides));
    assert.equal(answer.body.code, code, JSON.stringify(overrides));
  }
  // Only the three rights count: anything else in the list grants nothing.
  const filtered = await w.tin.peer('update_slice', peerWrite(w, { projectRightsAllowed: ['projects', 'slices-all', 'owner'] }));
  assert.equal(filtered.status, 403);
  assert.equal(filtered.body.code, E.rightRequired);
  assert.match(filtered.body.error, /calling relay did not grant the agent right "slices"/);
  assert.equal(w.tin.history(), before);
});

test('the home checks its own permission for the pairing per action, whatever the calling relay allowed', async () => {
  const w = world();
  const oakOnTin = w.tin.entry('oak');
  const refused = (permission, action, needed) => ({
    status: 403,
    body: {
      ok: false,
      code: CODES.forbidden,
      error: `This relay gives yours the permission "${permission}"; ${action} needs "${needed}". Nothing was read or changed.`,
      permission,
      needed,
    },
  });
  const state = () => ({ history: w.tin.history(), project: w.tin.project('quince'), s1: w.tin.slice(w.quince.id, 's1'), s2: w.tin.slice(w.quince.id, 's2') });
  const origin = peerWrite(w).origin;
  const reorder = peerWrite(w, { args: { project: w.quince.id, slices: { milestone: 'm1', order: ['s2', 's1'] } }, projectRightsAllowed: ['projects', 'slices', 'milestones'] });
  const proposal = { args: { project: w.quince.id, text: 'Label every row.' }, origin };
  const before = state();

  oakOnTin.permission = 'read';
  for (const [action, body] of [
    ['list_projects', { args: {}, origin }],
    ['read_project', { args: { project: w.quince.id }, origin }],
    ['next_slice', { args: { project: w.quince.id }, origin }],
  ]) {
    const answer = await w.tin.peer(action, body);
    assert.equal(answer.status, 200, `${action}: ${JSON.stringify(answer.body)}`);
  }
  assert.deepEqual(await w.tin.peer('update_slice', peerWrite(w)), refused('read', 'update_slice', 'prompt'));
  assert.deepEqual(await w.tin.peer('propose_rule', proposal), refused('read', 'propose_rule', 'prompt'));
  assert.deepEqual(await w.tin.peer('update_project', reorder), refused('read', 'update_project', 'full'));
  assert.deepEqual(state(), before);

  oakOnTin.permission = 'prompt';
  assert.deepEqual(await w.tin.peer('update_project', reorder), refused('prompt', 'update_project', 'full'));
  assert.deepEqual(state(), before);
  const slice = await w.tin.peer('update_slice', peerWrite(w));
  assert.equal(slice.status, 200, JSON.stringify(slice.body));
  assert.ok(w.tin.history() > before.history, 'the slice write is recorded');

  oakOnTin.permission = 'full';
  const project = await w.tin.peer('update_project', { ...reorder, writeId: 'w-2' });
  assert.equal(project.status, 200, JSON.stringify(project.body));
});

test('each action beyond the tracker\'s needs its own level of the pairing\'s permission here; below it the handler is never called', async () => {
  const w = world();
  assert.deepEqual({ ...PEER_HANDLER_PERMISSION }, {
    check_commit: 'read',
    project_activity: 'read',
    session_lineage: 'read',
    commit_check_result: 'prompt',
    release_claims: null,
    import_project: null,
    move_status: null,
    move_check: null,
    project_reopened: null,
    owner_page: null,
    owner_write: null,
    group_link: null,
  });
  assert.equal(peerActionPermission('unlisted_action', true), 'full', 'a handler not listed needs full');
  const actions = [...Object.keys(PEER_HANDLER_PERMISSION), 'unlisted_action'];
  const atRead = ['check_commit', 'project_activity', 'session_lineage', 'release_claims', 'import_project', 'move_status', 'move_check', 'project_reopened', 'owner_page', 'owner_write', 'group_link'];
  const allowed = { read: atRead, prompt: [...atRead, 'commit_check_result'], full: actions };
  const called = [];
  const handlers = Object.fromEntries(actions.map((action) => [action, async () => {
    called.push(action);
    return { handled: action };
  }]));
  const peer = createProjectPeer({ parts: w.tin.parts, registry: w.tin.registry, selfName: async () => 'tin-test', handlers, logger: quiet });
  const oakOnTin = w.tin.entry('oak');
  const before = w.tin.history();
  for (const permission of ['read', 'prompt', 'full']) {
    oakOnTin.permission = permission;
    for (const action of actions) {
      called.length = 0;
      const answer = await peer.handle({ action, req: tagPrincipal({ headers: {}, body: {} }, peerPrincipal(oakOnTin)), inbound: { inboundEnabled: () => true } });
      if (allowed[permission].includes(action)) {
        assert.deepEqual(answer, { status: 200, body: { ok: true, relay: 'tin-test', handled: action } }, `${permission} ${action}`);
        assert.deepEqual(called, [action]);
        continue;
      }
      const needed = action === 'commit_check_result' ? 'prompt' : 'full';
      assert.deepEqual(answer, {
        status: 403,
        body: {
          ok: false,
          code: CODES.forbidden,
          error: `This relay gives yours the permission "${permission}"; ${action} needs "${needed}". Nothing was read or changed.`,
          permission,
          needed,
        },
      }, `${permission} ${action}`);
      assert.deepEqual(called, [], `${permission} ${action}: the handler is not called`);
    }
  }
  assert.equal(w.tin.history(), before);
});

test('the wired re-check result from a pairing that is read-only here is refused before its handler; the reads at read pass the gate', async () => {
  const w = world();
  const oakOnTin = w.tin.entry('oak');
  oakOnTin.permission = 'read';
  const state = () => ({ history: w.tin.history(), s1: w.tin.slice(w.quince.id, 's1'), s2: w.tin.slice(w.quince.id, 's2') });
  const before = state();
  assert.deepEqual(await w.tin.peer('commit_check_result', { jobId: 'job-1', commit: '1'.repeat(40), result: 'ok' }), {
    status: 403,
    body: {
      ok: false,
      code: CODES.forbidden,
      error: 'This relay gives yours the permission "read"; commit_check_result needs "prompt". Nothing was read or changed.',
      permission: 'read',
      needed: 'prompt',
    },
  });
  assert.deepEqual(state(), before);
  for (const action of Object.keys(PEER_HANDLER_PERMISSION).filter((name) => name !== 'commit_check_result')) {
    const answer = await w.tin.peer(action, {});
    assert.notEqual(answer.body.code, CODES.forbidden, `${action}: ${JSON.stringify(answer.body)}`);
    assert.notEqual(answer.body.code, CODES.unsupported, `${action} is wired: ${JSON.stringify(answer.body)}`);
  }
  assert.deepEqual(state(), before);
  oakOnTin.permission = 'prompt';
  const answer = await w.tin.peer('commit_check_result', { jobId: 'job-1', commit: '1'.repeat(40), result: 'ok' });
  assert.notEqual(answer.body.code, CODES.forbidden, JSON.stringify(answer.body));
  assert.deepEqual(state(), before, 'no pending check to answer: nothing changes');
});

test('group_link from a read-only pairing: the caller writes its own mirror rows and detaches only its own groups; another home\'s rows stay', async () => {
  const w = world();
  // tin's notices to oak go through, so an attach on tin below is sent for real.
  w.noOutbound.delete('tin');
  for (const other of ['tin', 'elm']) w.oak.entry(other).permission = 'read';
  for (const other of ['oak', 'elm']) w.tin.entry(other).permission = 'read';
  w.oak.db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES ('grp_1', 'Crew', NULL, ?, ?)`).run(AT, AT);
  const mirror = () => w.oak.db.prepare(`SELECT home_relay_id AS home, project_id AS project, group_id AS grp, attached, home_seq AS seq FROM ${GROUP_LINKS_TABLE} ORDER BY home_relay_id`).all();
  const notice = (extra) => ({ args: { projectId: w.quince.id, groupId: 'grp_1', projectKey: 'quince', projectName: PROJECT_NAME, ...extra } });

  // The home at read: its notice is stored under its own id.
  assert.deepEqual(await w.oak.peer('group_link', notice({ attached: true, seq: 5 }), { from: 'tin' }), {
    status: 200,
    body: { ok: true, relay: 'oak-test', projectId: w.quince.id, groupId: 'grp_1', applied: true, attached: true },
  });
  const tinRow = { home: IDS.tin, project: w.quince.id, grp: 'grp_1', attached: 1, seq: 5 };
  assert.deepEqual(mirror(), [tinRow]);

  // Another relay naming the same project and group writes a row of its own.
  const elmDetach = await w.oak.peer('group_link', notice({ attached: false, seq: 9 }), { from: 'elm' });
  assert.equal(elmDetach.status, 200, JSON.stringify(elmDetach.body));
  assert.deepEqual(mirror(), [{ home: IDS.elm, project: w.quince.id, grp: 'grp_1', attached: 0, seq: 9 }, tinRow]);
  // Naming the home as another relay is refused; nothing changes.
  const spoof = await w.oak.peer('group_link', notice({ attached: false, seq: 10, homeRelayId: IDS.tin }), { from: 'elm' });
  assert.equal(spoof.status, 403, JSON.stringify(spoof.body));
  assert.equal(spoof.body.code, E.ownerOnly);
  assert.deepEqual(mirror(), [{ home: IDS.elm, project: w.quince.id, grp: 'grp_1', attached: 0, seq: 9 }, tinRow]);

  // The group's relay at read: elm's group_deleted does not detach oak's group on tin; oak's does.
  const tinService = w.tin.parts.service();
  tinService.attachGroup(owner, 'quince', { relayId: IDS.oak, groupId: 'grp_9' });
  const attachedOnTin = () => tinService.projectsWithGroup(IDS.oak, 'grp_9').length;
  assert.equal(attachedOnTin(), 1);
  const deleted = { args: { projectId: w.quince.id, groupId: 'grp_9', attached: false, reason: 'group_deleted' } };
  const fromElm = await w.tin.peer('group_link', deleted, { from: 'elm' });
  assert.equal(fromElm.status, 200, JSON.stringify(fromElm.body));
  assert.equal(fromElm.body.detached, false);
  assert.equal(attachedOnTin(), 1);
  const fromOak = await w.tin.peer('group_link', deleted, { from: 'oak' });
  assert.equal(fromOak.status, 200, JSON.stringify(fromOak.body));
  assert.equal(fromOak.body.detached, true);
  assert.equal(attachedOnTin(), 0);
});

test('a write its own relay allows is refused by the home whose pairing is read-only: sent once, nothing changed there', async () => {
  const w = world({ permissions: { 'tin>oak': 'read' } });
  w.oak.unlock('c-b', 'tin');
  assert.equal(w.oak.entry('tin').permission, 'full');
  const before = { history: w.tin.history(), s1: w.tin.slice(w.quince.id, 's1') };
  const answer = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  const name = w.oak.entry('tin').name;
  assert.equal(answer.body.code, CODES.forbidden, JSON.stringify(answer.body));
  assert.equal(answer.body.relay, name);
  assert.equal(answer.body.remoteCode, CODES.forbidden);
  assert.equal(answer.body.permission, 'read');
  assert.equal(answer.body.needed, 'prompt');
  assert.ok(answer.body.error.startsWith(`Relay "${name}" gives this relay the permission "read"; update_slice needs "prompt" there. Nothing was read or changed there.`), answer.body.error);
  assert.equal(w.sent({ from: 'oak', to: 'tin', path: PEER_PATHS.update_slice }).length, 1, 'the caller allowed it and sent it');
  assert.deepEqual({ history: w.tin.history(), s1: w.tin.slice(w.quince.id, 's1') }, before);
  const read = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
});

test('a commit id padded with zeros is refused by the caller before it is sent, and by the home', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  const padded = `bbbf8c85${'0'.repeat(32)}`;
  const paddedText = /Looks padded with zeros: pass the real full id \(git rev-parse <hex>\)/;
  assert.equal((await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'in_progress' })).status, 200);
  const before = w.tin.history();
  const sentBefore = w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length;
  for (const [slice, state] of [['s2', 'implemented'], ['s2', 'verified']]) {
    const refused = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice, state, check_note: 'x', commit: padded });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, E.invalid);
    assert.match(refused.body.error, paddedText);
  }
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, sentBefore, 'nothing was sent');
  // Sent anyway, the home refuses it too.
  const atHome = await w.tin.peer('update_slice', peerWrite(w, { args: { project: w.quince.id, slice: 's2', state: 'implemented', commit: padded } }));
  assert.equal(atHome.body.code, E.invalid);
  assert.match(atHome.body.error, paddedText);
  assert.equal(w.tin.history(), before);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'in_progress');
  const real = `${'f'.repeat(37)}000`;
  const taken = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'implemented', commit: real });
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  assert.equal(JSON.parse(w.tin.slice(w.quince.id, 's2').implemented_json).commit, real);
});

test('a verify before its dependencies on a paired relay: the home takes it, and its note comes back on the state step and at the top', async () => {
  const w = world();
  w.tin.parts.service().editSlice(owner, 'quince', 's2', { dependsOn: ['s1'] });
  w.oak.unlock('c-b', 'tin');
  w.oak.unlock('c-other', 'tin');
  for (const state of ['in_progress', 'implemented']) {
    const moved = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(moved.body.note, undefined);
  }
  const verified = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'verified', check_note: 'ran it' }, { conversationId: 'c-other' });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'verified');
  assert.match(verified.body.note, /^Verified, but slices it depends on are not verified: s1 \(planned\)\. The project shows the warning verified_before_dependency/);
  assert.equal(verified.body.done[0].note, verified.body.note);
});

test('write ids: the same id twice is one write; another relay\'s copy of an id is its own write', async () => {
  const w = world();
  const before = w.tin.history();
  const first = await w.tin.peer('update_slice', peerWrite(w, { writeId: 'w-twice' }));
  assert.equal(first.status, 200);
  const again = await w.tin.peer('update_slice', peerWrite(w, { writeId: 'w-twice', args: { project: w.quince.id, slice: 's1', notes: 'something else' } }));
  assert.equal(again.status, 200);
  assert.equal(again.body.done[0].duplicate, true);
  assert.equal(w.tin.history(), before + 1);
  assert.equal(w.tin.slice(w.quince.id, 's1').notes_md, 'dig deeper');
  const stored = w.tin.db.prepare('SELECT write_id FROM project_write_results').all().map((row) => row.write_id);
  assert.deepEqual(stored, [`${IDS.oak}:w-twice.1`]);

  // elm sends oak's write id for the same project: elm's own write.
  const fromElm = await w.tin.peer('update_slice', peerWrite(w, {
    writeId: 'w-twice',
    args: { project: w.quince.id, slice: 's1', notes: 'from the other relay' },
    origin: { relayId: IDS.elm, conversationId: 'c-e' },
  }), { from: 'elm' });
  assert.equal(fromElm.status, 200);
  assert.notEqual(fromElm.body.done[0].duplicate, true);
  assert.equal(w.tin.history(), before + 2);
  assert.equal(w.tin.slice(w.quince.id, 's1').notes_md, 'from the other relay');
  assert.equal(w.tin.lastActor().relayId, IDS.elm);
});

test('the writer is the key\'s relay; the lineage root counts only when it names that relay', async () => {
  const w = world();
  // A body that claims elm: recorded as oak, the key's relay.
  const claimed = await w.tin.peer('update_slice', peerWrite(w, {
    writeId: 'w-a',
    origin: { relayId: IDS.elm, relayName: 'elm-test', conversationId: 'c-b', lineage: [{ relayId: IDS.elm, conversationId: 'c-elsewhere' }] },
  }));
  assert.equal(claimed.status, 200);
  let actor = w.tin.lastActor();
  assert.equal(actor.relayId, IDS.oak);
  assert.equal(actor.conversationId, 'c-b', 'a lineage starting elsewhere: the calling session itself');
  assert.equal(actor.relayName, 'oak-test');
  const rooted = await w.tin.peer('update_slice', peerWrite(w, {
    writeId: 'w-b',
    args: { project: w.quince.id, slice: 's1', notes: 'second pass' },
    origin: { relayId: IDS.oak, conversationId: 'c-child', lineage: [{ relayId: IDS.oak, conversationId: 'c-root' }, { relayId: IDS.oak, conversationId: 'c-child' }] },
  }));
  assert.equal(rooted.status, 200);
  actor = w.tin.lastActor();
  assert.equal(actor.conversationId, 'c-root');
  assert.equal(actor.calledAs, 'c-child');
});

// ─── The caller: reach, permission, rate limit, before anything is sent ─────

test('a read-only pairing refuses update_slice with no card, no count and no request', async () => {
  const w = world({ permissions: { 'oak>tin': 'read' } });
  w.oak.unlock('c-b', 'tin');
  for (let index = 0; index <= REMOTE_RELAY_LIMITS.writesPerMinute; index += 1) {
    const answer = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
    assert.equal(answer.status, 403);
    assert.equal(answer.body.code, CODES.forbidden);
  }
  assert.equal(w.log.length, 0);
  assert.equal(w.oak.rightCards.length, 0);
  assert.equal(w.oak.approvals.length, 0);
  const read = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince' });
  assert.equal(read.status, 200);
  // None of the refusals was counted: a write the pairing allows goes through.
  w.oak.entry('tin').permission = 'prompt';
  const allowed = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  w.oak.entry('tin').permission = 'prompt';
  const project = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', goal: 'More fruit' });
  assert.equal(project.body.code, CODES.forbidden, 'update_project needs full');
});

for (const action of ['create_session', 'update_session']) {
  test(`${action} with project_relay naming a locked relay: the lock, nothing sent, nothing created or stored`, async () => {
    const w = world();
    const base = action === 'create_session' ? { relay: 'this', text: 'start the beds' } : { relay: 'this', session: 'c-other' };
    const variants = [
      ['a key', { project: 'quince' }],
      ['an id', { project: w.quince.id, slice: w.s1.id }],
    ];
    for (const offline of [false, true]) {
      if (offline) w.offline.add('tin');
      for (const [what, project] of variants) {
        const conversations = w.oak.conversations();
        const answer = await w.oak.run(action, { ...base, ...project, project_relay: 'tin-test' });
        assert.equal(answer.status, 403, `${what}${offline ? ' (offline)' : ''}`);
        assert.equal(answer.body.code, CODES.locked);
        assert.equal(w.oak.conversations(), conversations);
      }
    }
    // The session's own project is quince: plum by its id is still locked.
    ownQuince(w);
    w.offline.clear();
    const other = await w.oak.run(action, { ...base, project: w.plum.id, project_relay: 'tin-test' });
    assert.equal(other.body.code, CODES.locked);
    assert.match(other.body.error, /only its own project there/);
    assert.equal(w.log.length, 0);
    assert.equal(w.oak.localCalls.length, 0);
    assert.equal(w.oak.ref('c-other'), null);
    // By key, the one read of the own project answers which it is: still locked.
    const byKey = await w.oak.run(action, { ...base, project: 'plum', project_relay: 'tin-test' });
    assert.equal(byKey.body.code, CODES.locked);
    assert.equal(w.sent({ to: 'tin', method: 'POST' }).every((row) => row.body.args.project === w.quince.id), true);
    assert.equal(w.oak.localCalls.length, 0);
  });
}

test('create_session settles a paired relay\'s project there and hands the bootstrap the checked ref; offline only by ids', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  const created = await w.oak.run('create_session', { relay: 'this', text: 'start the beds', project: 'quince', slice: 's1', project_relay: 'tin-test' });
  const sent = JSON.stringify(w.oak.localCalls);
  assert.ok(sent.includes(JSON.stringify({ homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id }).slice(1, -1)), sent + JSON.stringify(created.body));
  w.oak.localCalls.length = 0;
  w.offline.add('tin');
  const byKey = await w.oak.run('create_session', { relay: 'this', text: 'start', project: 'quince', project_relay: 'tin-test' });
  assert.equal(byKey.body.code, CODES.offline);
  assert.equal(w.oak.localCalls.length, 0);
  await w.oak.run('create_session', { relay: 'this', text: 'start', project: w.quince.id, slice: w.s1.id, project_relay: 'tin-test' });
  assert.match(JSON.stringify(w.oak.localCalls), /"unverified":true/);
  // From here, project_relay names this relay for a session on a paired one; a third relay's project is refused.
  w.offline.clear();
  w.log.length = 0;
  const elsewhere = await w.oak.run('create_session', { relay: 'tin-test', text: 'start', project: 'quince', project_relay: 'elm-test' });
  assert.equal(elsewhere.status, 400);
  assert.equal(elsewhere.body.code, CODES.invalidInput);
  assert.equal(w.log.length, 0);
});

// A session on a paired relay, linked from here to a project kept here:
// oak's session routes as they answer a paired relay's dispatcher.
function sessionRoutes(w, name) {
  const calls = [];
  w.noOutbound.delete('tin');
  w[name].sessionRoute = async (method, path, opts) => {
    if (method === 'GET' && path === '/api/status') return { version: '0.9.40', platform: 'linux', supportedRelayModes: ['agent'], defaultRelayMode: 'agent', workspaceRootPath: '/home/dev/work' };
    if (method === 'GET' && path === '/api/models') return { models: ['claude-sonnet-5'], defaultModel: 'claude-sonnet-5', providersByModel: { 'claude-sonnet-5': ['claude'] } };
    if (method === 'GET' && path === '/api/settings/claude') return { configured: true, enabled: true, model: 'claude-sonnet-5', models: ['claude-sonnet-5'], availableModels: [] };
    if (method === 'GET' && path.startsWith('/api/conversation/')) return { id: path.split('/')[3], title: 'beds', runtimeSession: { providerType: 'claude' } };
    if (method === 'GET') throw remoteRelayHttpError({ name: `${name}-test` }, 404, { ok: false, error: 'Not found' });
    const body = opts.body ?? {};
    calls.push({ method, path, body });
    // oak keeps no project of these keys: one not settled by its home is not found.
    if (!body.settledProjectRef && (body.project || body.settings?.project)) {
      throw remoteRelayHttpError({ name: `${name}-test` }, 404, { ok: false, code: E.notFound, error: 'no such project. Nothing was changed.' });
    }
    if (path === '/api/conversation/bootstrap') return { ok: true, conversationId: 'c-new', projectRef: body.settledProjectRef || null };
    return { ok: true, startedByCaller: true, approvalNeeded: false, settings: {}, changed: body.settings?.project ? ['project', 'slice'] : [] };
  };
  return calls;
}

test('a session on a paired relay is linked from here to a project kept here: project_relay "this" sends the checked ref and ids', async () => {
  const w = world();
  const calls = sessionRoutes(w, 'oak');
  addConversation(w.tin.db, 'c-b');
  w.tin.unlock('c-b', 'oak');
  const created = await w.tin.run('create_session', { relay: 'oak-test', text: 'start the beds', project: 'quince', slice: 's1', project_relay: 'this' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const boot = calls.find((row) => row.path === '/api/conversation/bootstrap').body;
  assert.deepEqual(boot.settledProjectRef, { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
  assert.deepEqual([boot.project, boot.slice], [w.quince.id, w.s1.id], 'ids, not the key: an older target finds no project of its own');

  const updated = await w.tin.run('update_session', { relay: 'oak-test', session: 'c-new', project: 'quince', project_relay: 'tin-test' });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const patch = calls.filter((row) => row.method === 'PATCH').at(-1).body;
  assert.deepEqual(patch.settledProjectRef, { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: null });
  assert.equal(patch.settings.project, w.quince.id);

  // Without project_relay the paired relay looks for its own project: the refusal says what to pass.
  const plain = await w.tin.run('update_session', { relay: 'oak-test', session: 'c-new', project: 'quince' });
  assert.equal(plain.status, 404, JSON.stringify(plain.body));
  assert.match(plain.body.error, /^no such project\. Nothing was changed\. A project "quince" is kept on this relay: pass project_relay "this" to link the session on relay "oak-test" to it\.$/);
  const unknown = await w.tin.run('update_session', { relay: 'oak-test', session: 'c-new', project: 'medlar' });
  assert.doesNotMatch(unknown.body.error, /project_relay/);

  // A third relay's project is linked from the session's own relay or from that one.
  const third = await w.tin.run('update_session', { relay: 'oak-test', session: 'c-new', project: 'larch', project_relay: 'elm-test' });
  assert.equal(third.status, 400);
  assert.equal(third.body.code, CODES.invalidInput);
  assert.match(third.body.error, /^For a session on a paired relay, project_relay names this relay \("this" or "tin-test"\)/);
  const missing = await w.tin.run('update_session', { relay: 'oak-test', session: 'c-new', project: 'medlar', project_relay: 'this' });
  assert.equal(missing.body.code, E.notFound);
  assert.equal(calls.filter((row) => row.method === 'PATCH').length, 2 + 2, 'the refused ones sent nothing but the two dry runs of the plain calls');
});

test('create_session with a paired relay\'s paused project: the checked ref carries the pause, this relay\'s bootstrap holds it until the owner allows', async () => {
  const w = world();
  w.tin.parts.service().updateProject(owner, 'quince', { state: 'paused', pausedUntil: '2026-12-24', pauseNote: 'Frost on the beds' });
  w.oak.unlock('c-b', 'tin');
  // oak's own bootstrap route, as it answers its relay_tool: held unless the Allow came along.
  w.oak.localBootstrap = (target, body) => {
    const held = pausedBootstrapRefusal(markRemoteRelayLoopbackRequest({ headers: {}, body }), { remote: true, local: true }, body.settledProjectRef, { settled: true });
    if (held) throw remoteRelayHttpError(target, held.status, held.body);
    return { ok: true, conversationId: 'c-new' };
  };
  await w.oak.run('create_session', { relay: 'this', text: 'start the beds', project: 'quince', slice: 's1', project_relay: 'tin-test' });
  const boots = w.oak.localCalls.filter((call) => call.path === '/api/conversation/bootstrap');
  assert.equal(boots.length, 2, JSON.stringify(w.oak.localCalls));
  assert.deepEqual(boots[0].body.settledProjectRef.paused, { key: 'quince', pausedUntil: '2026-12-24T00:00:00.000Z' });
  assert.equal('pausedProjectAllowed' in boots[0].body, false);
  assert.equal(boots[1].body.pausedProjectAllowed, true);
  const cards = w.oak.approvals.filter((request) => request.pausedProject);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].pausedProject, { key: 'quince', pausedUntil: '2026-12-24T00:00:00.000Z' });
  const shown = JSON.stringify([boots, cards]);
  assert.equal(shown.includes('Frost') || shown.includes(PROJECT_NAME), false, 'never the note or the name');
});

// ─── Without a mention: the session's own project ───────────────────────────

test('without a mention a session reaches its own project on the home, and nothing else there', async () => {
  const w = world();
  ownQuince(w);
  // (a) its own project, with or without relay, by key or id.
  const ready = await w.oak.run('update_slice', { project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.equal(ready.body.relay, 'tin-test');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'ready');
  const read = await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id });
  assert.equal(read.status, 200);
  assert.equal(read.body.project.id, w.quince.id);
  const listed = await w.oak.run('list_projects', { relay: 'tin-test' });
  assert.deepEqual(listed.body.projects.map((row) => row.key), ['quince']);
  assert.equal('totals' in listed.body, false);
  // (b) another project, the home's sessions, a new project: locked.
  const sentBefore = w.log.length;
  for (const [action, args] of [
    ['read_project', { relay: 'tin-test', project: w.plum.id }],
    ['update_slice', { relay: 'tin-test', project: w.plum.id, slice: 's1', state: 'ready' }],
    ['update_project', { relay: 'tin-test', project: 'pear', create: true, name: 'Pear' }],
    ['list_sessions', { relay: 'tin-test' }],
    ['read_session', { relay: 'tin-test', session: 'c-somewhere' }],
  ]) {
    const answer = await w.oak.run(action, args);
    assert.equal(answer.status, 403, action);
    assert.equal(answer.body.code, CODES.locked, action);
  }
  assert.equal(w.log.length, sentBefore, 'nothing was sent for those');
  const byKey = await w.oak.run('next_slice', { relay: 'tin-test', project: 'plum' });
  assert.equal(byKey.body.code, CODES.locked);
  // (c) a session without a project ref: locked, nothing sent.
  const count = w.log.length;
  const none = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'in_progress' }, { conversationId: 'c-none' });
  assert.equal(none.body.code, CODES.locked);
  assert.equal(w.log.length, count);
});

test('at hop 2 a session still updates its own slice on the home, and the home calls nobody', async () => {
  const w = world();
  ownQuince(w);
  w.oak.callers.set('c-b', { hops: 2, origins: [{ relayId: IDS.elm, verified: true }] });
  const answer = await w.oak.run('update_slice', { project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.sent({ from: 'tin' }).length, 0);
  assert.equal(w.sent({ from: 'oak', to: 'tin', method: 'POST' }).at(-1).hops, 3);
});

test('a session whose project lives on a relay no longer paired gets PROJECT_HOME_UNPAIRED', async () => {
  const w = world();
  w.oak.setRef('c-b', { homeRelayId: 'relay-far-id', projectId: 'prj_far' });
  const answer = await w.oak.run('read_project', { project: 'prj_far' });
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, CODES.projectHomeUnpaired);
  assert.equal(w.log.length, 0);
});

// ─── Agent rights: the caller's ──────────────────────────────────────────────

test('the caller\'s "always allow slices" reorders slices on the home with no grant there', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', slices: { milestone: 'm1', order: ['s2', 's1'] } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.done.map((step) => step.step), ['order_slices']);
  assert.equal(w.oak.rightCards.length, 0);
  assert.equal(w.tin.rightCards.length, 0);
  const sentWrite = w.sent({ to: 'tin', path: PEER_PATHS.update_project })[0];
  assert.deepEqual(sentWrite.body.projectRightsAllowed, ['slices']);
  assert.equal(w.tin.lastActor().relayId, IDS.oak);
});

// ─── slices.move on the home ─────────────────────────────────────────────────

function withMilestones(w) {
  const service = w.tin.parts.service();
  service.addMilestone(owner, 'quince', { key: 'm2', title: 'Pruning' });
  service.addMilestone(owner, 'quince', { key: 'later', title: 'Some day' });
  service.parkMilestone(owner, 'quince', 'later');
  const id = (key) => w.tin.db.prepare('SELECT id FROM project_milestones WHERE project_id = ? AND key = ?').get(w.quince.id, key).id;
  return { m1: id('m1'), m2: id('m2'), later: id('later') };
}

test('slices.move on the home: slices alone between open milestones, the milestones right too into a parked one, asked by the caller', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  const ids = withMilestones(w);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', slices: { move: [{ slice: 's2', milestone: 'm2' }] } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.done.map((step) => [step.step, step.milestoneId]), [['move_slice', ids.m2]]);
  assert.equal(w.tin.slice(w.quince.id, 's2').milestone_id, ids.m2);
  assert.deepEqual(w.oak.rightCards, []);
  assert.deepEqual(w.sent({ to: 'tin', path: PEER_PATHS.update_project })[0].body.projectRightsAllowed, ['slices']);

  const parked = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', slices: { move: [{ slice: 's1', milestone: 'later' }] } });
  assert.equal(parked.status, 200, JSON.stringify(parked.body));
  assert.deepEqual(w.oak.rightCards, ['milestones']);
  assert.deepEqual([...w.sent({ to: 'tin', path: PEER_PATHS.update_project })[1].body.projectRightsAllowed].sort(), ['milestones', 'slices']);
  assert.equal(w.tin.slice(w.quince.id, 's1').milestone_id, ids.later);
});

test('slices.move into a parked milestone without the milestones right: refused on the caller, nothing sent', async () => {
  const w = world({ levels: { oak: { slices: 'always' } }, rightAnswer: { oak: { approved: false } } });
  w.oak.unlock('c-b', 'tin');
  withMilestones(w);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', slices: { move: [{ slice: 's1', milestone: 'later' }] } });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(w.oak.rightCards, ['milestones']);
  assert.equal(w.sent({ path: PEER_PATHS.update_project }).length, 0);
});

test('slices.move into a parked milestone with only the slices right granted: the home refuses the whole write before any step', async () => {
  const w = world();
  const ids = withMilestones(w);
  const answer = await w.tin.peer('update_project', peerWrite(w, {
    args: { project: w.quince.id, milestones: { update: [{ milestone: 'm2', title: 'Gravel paths' }] }, slices: { move: [{ slice: 's1', milestone: 'later' }] } },
    projectRightsAllowed: ['slices'],
  }));
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.rightRequired);
  assert.match(answer.body.error, /calling relay did not grant the agent right "milestones"/);
  assert.deepEqual(answer.body.details.done, []);
  assert.equal(w.tin.parts.service().readProject(w.quince.id).milestones.find((m) => m.key === 'm2').title, 'Pruning', 'the milestone change before the move is not applied');
  assert.equal(w.tin.slice(w.quince.id, 's1').milestone_id, ids.m1);
});

test('a paired relay\'s agent is refused close_milestone and a name or goal change on the home whatever rights it granted: PROJECT_OWNER_ONLY, nothing done', async () => {
  const w = world();
  withMilestones(w);
  const before = w.tin.history();
  const project = () => w.tin.project('quince');
  const named = [project().name, project().goal];
  for (const args of [
    { close_milestone: 'm2' },
    { name: 'Quince Walk' },
    { goal: 'Fruit all year' },
    { milestones: { add: [{ key: 'm3', title: 'Harvest' }] }, goal: 'Fruit all year' },
    { milestones: { park: ['m2'] }, close_milestone: 'm2' },
  ]) {
    const what = JSON.stringify(args);
    const answer = await w.tin.peer('update_project', peerWrite(w, { args: { project: w.quince.id, ...args }, projectRightsAllowed: ['projects', 'slices', 'milestones'] }));
    assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, E.ownerOnly, what);
    assert.match(answer.body.error, /owner's alone: an agent of a paired relay never does it on the project's home, whatever rights its relay granted/, what);
    assert.deepEqual(answer.body.details.done, [], what);
  }
  assert.equal(w.tin.history(), before);
  assert.deepEqual([project().name, project().goal], named);
  assert.deepEqual(w.tin.parts.service().readProject(w.quince.id).milestones.map((m) => [m.key, m.state]), [['m1', 'open'], ['m2', 'open'], ['later', 'parked']]);
});

test('a paired relay\'s agent asking to close a milestone or rename: refused on its own relay with PROJECT_OWNER_ONLY, no card, nothing sent', async () => {
  const w = world({ levels: { oak: { milestones: 'always', slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  withMilestones(w);
  for (const args of [{ close_milestone: 'm2' }, { name: 'Quince Walk' }, { goal: 'Fruit all year' }]) {
    const what = JSON.stringify(args);
    const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', ...args });
    assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, E.ownerOnly, what);
  }
  assert.deepEqual(w.oak.rightCards, []);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_project }).length, 0);
  assert.equal(w.tin.parts.service().readProject(w.quince.id).milestones.find((m) => m.key === 'm2').state, 'open');
  assert.equal(w.tin.project('quince').name, PROJECT_NAME);
});

test('a paired relay\'s agent with the milestones right still parks and unparks, and moves a slice into a parked milestone', async () => {
  const w = world({ levels: { oak: { milestones: 'always', slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  const ids = withMilestones(w);
  const state = (key) => w.tin.parts.service().readProject(w.quince.id).milestones.find((m) => m.key === key).state;
  const parked = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { park: ['m2'] } });
  assert.equal(parked.status, 200, JSON.stringify(parked.body));
  assert.equal(state('m2'), 'parked');
  const unparked = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { unpark: ['m2'] } });
  assert.equal(unparked.status, 200, JSON.stringify(unparked.body));
  assert.equal(state('m2'), 'open');
  const moved = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', slices: { move: [{ slice: 's1', milestone: 'later' }] } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').milestone_id, ids.later);
  assert.deepEqual(w.oak.rightCards, []);
});

// An older home's contract knows no slices.move: it drops it unseen and runs the rest.
function olderHome(w) {
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_project && record.body?.args?.slices) delete record.body.args.slices.move;
  });
}

test('an older home drops slices.move: the caller answers that it was not applied, with nothing done', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  const ids = withMilestones(w);
  olderHome(w);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', slices: { move: [{ slice: 's2', milestone: 'm2' }] } });
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.unsupported);
  assert.match(answer.body.error, /^the home relay is older: slices\.move was not applied/);
  assert.deepEqual(answer.body.details.done, []);
  assert.equal(w.tin.slice(w.quince.id, 's2').milestone_id, ids.m1);
});

test('an older home drops slices.move next to another change: the other change is done and listed, the move is not', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  const ids = withMilestones(w);
  olderHome(w);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { add: [{ key: 'm3', title: 'Harvest' }] }, slices: { move: [{ slice: 's2', milestone: 'm2' }] } });
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.unsupported);
  assert.match(answer.body.error, /^the home relay is older: slices\.move was not applied/);
  assert.deepEqual(answer.body.details.done.map((step) => step.step), ['add_milestone']);
  assert.ok(w.tin.parts.service().readProject(w.quince.id).milestones.some((m) => m.key === 'm3'));
  assert.equal(w.tin.slice(w.quince.id, 's2').milestone_id, ids.m1);
});

test('update_slice milestone on a paired home moves the slice there; an older home that drops it answers slices.move was not applied', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  const ids = withMilestones(w);
  const moved = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', milestone: 'm2' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.done.map((step) => step.step), ['move_slice']);
  assert.equal(w.tin.slice(w.quince.id, 's2').milestone_id, ids.m2);
  assert.deepEqual(w.oak.rightCards, []);

  // An older home's contract knows no update_slice milestone or after: it drops them unseen.
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice && record.body?.args) {
      delete record.body.args.milestone;
      delete record.body.args.after;
    }
  });
  // Alone: the home refuses the call as empty, and the caller says the move was not applied.
  const alone = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', milestone: 'm1', after: 's1' });
  assert.equal(alone.status, 409, JSON.stringify(alone.body));
  assert.equal(alone.body.code, CODES.unsupported);
  assert.match(alone.body.error, /^the home relay is older: slices\.move was not applied on "tin-test"\. The other changes in details\.done were made there\.$/);
  assert.deepEqual(alone.body.details.done, []);
  assert.equal(w.tin.slice(w.quince.id, 's2').milestone_id, ids.m2);
  // Next to a claim: the claim is made and listed, the move is not.
  const claimed = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'in_progress', milestone: 'm1' });
  assert.equal(claimed.status, 409, JSON.stringify(claimed.body));
  assert.equal(claimed.body.code, CODES.unsupported);
  assert.match(claimed.body.error, /^the home relay is older: slices\.move was not applied/);
  assert.equal(claimed.body.details.done.some((step) => step.step === 'move_slice'), false);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'in_progress', 'the claim in the same call is made');
  assert.equal(w.tin.slice(w.quince.id, 's2').milestone_id, ids.m2);
});

test('update_slice depends_on on a paired home sets and clears it there, a cycle is refused there; an older home that drops it answers depends_on was not applied', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  const deps = (key) => JSON.parse(w.tin.slice(w.quince.id, key).depends_on_json || '[]');
  const s1 = w.tin.slice(w.quince.id, 's1').id;
  const set = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', depends_on: ['s1'] });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.done.map((step) => step.step), ['depends_on']);
  assert.deepEqual(deps('s2'), [s1]);
  const cycle = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', depends_on: ['s2'] });
  assert.equal(cycle.body.code, 'PROJECT_DEPENDENCY', JSON.stringify(cycle.body));
  assert.deepEqual(deps('s1'), []);
  const cleared = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', depends_on: [] });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(deps('s2'), []);
  assert.deepEqual(w.oak.rightCards, []);

  // An older home's contract knows no update_slice depends_on: it drops it unseen.
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice && record.body?.args) delete record.body.args.depends_on;
  });
  const alone = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', depends_on: ['s1'] });
  assert.equal(alone.status, 409, JSON.stringify(alone.body));
  assert.equal(alone.body.code, CODES.unsupported);
  assert.match(alone.body.error, /^the home relay is older: depends_on was not applied on "tin-test"\./);
  assert.deepEqual(alone.body.details.done, []);
  const claimed = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'in_progress', depends_on: ['s1'] });
  assert.equal(claimed.status, 409, JSON.stringify(claimed.body));
  assert.match(claimed.body.error, /^the home relay is older: depends_on was not applied/);
  assert.deepEqual(claimed.body.details.done.map((step) => step.step), ['state']);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'in_progress');
  assert.deepEqual(deps('s2'), []);
});

test('read_project view compact on a paired home: the home answers it; an older home answers in full and this relay compacts it', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  const compact = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', view: 'compact', states: ['ready'] });
  assert.equal(compact.status, 200, JSON.stringify(compact.body));
  assert.deepEqual([compact.body.ok, compact.body.relay, compact.body.view], [true, 'tin-test', 'compact']);
  assert.equal('links' in compact.body, false);
  assert.deepEqual(w.sent({ to: 'tin', path: PEER_PATHS.read_project }).at(-1).body.args, { relay: 'tin-test', project: 'quince', view: 'compact', states: ['ready'] });

  w.before.push((record) => {
    if (record.path === PEER_PATHS.read_project && record.body?.args) {
      delete record.body.args.view;
      delete record.body.args.states;
    }
  });
  const older = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', view: 'compact', states: ['ready'] });
  assert.equal(older.status, 200, JSON.stringify(older.body));
  assert.equal(older.body.view, 'compact');
  assert.equal('links' in older.body, false);
  assert.equal('history' in older.body, false);
  assert.deepEqual(older.body.milestones, compact.body.milestones);
});

test('read_project slice on a paired home: by key and by id; unknown refused; an older home answers in full and this relay picks the slice out', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  // What the home sends over the link: the slice alone, not the whole project.
  const wire = [];
  w.after.push((record, reply) => { if (record.path === PEER_PATHS.read_project) wire.push([reply.body?.view, Array.isArray(reply.body?.milestones)]); });
  const byKey = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', slice: 's1' });
  assert.equal(byKey.status, 200, JSON.stringify(byKey.body));
  assert.deepEqual(wire, [['slice', false]]);
  assert.deepEqual([byKey.body.ok, byKey.body.relay, byKey.body.view, byKey.body.slice.id, byKey.body.slice.key, byKey.body.slice.version], [true, 'tin-test', 'slice', w.s1.id, 's1', w.s1.version]);
  assert.deepEqual(Object.keys(byKey.body).sort(), ['milestone', 'ok', 'project', 'relay', 'slice', 'view']);
  assert.equal(byKey.body.milestone.key, 'm1');
  assert.deepEqual(w.sent({ to: 'tin', path: PEER_PATHS.read_project }).at(-1).body.args, { relay: 'tin-test', project: 'quince', slice: 's1' });
  const byId = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', slice: w.s1.id });
  assert.equal(byId.status, 200, JSON.stringify(byId.body));
  assert.deepEqual(byId.body.slice, byKey.body.slice);

  const unknown = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', slice: 'nope' });
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
  assert.equal(unknown.body.code, E.sliceNotFound);
  // Refused here, before anything is sent.
  const sent = w.sent({ to: 'tin', path: PEER_PATHS.read_project }).length;
  const both = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', slice: 's1', view: 'compact' });
  assert.equal(both.status, 400, JSON.stringify(both.body));
  assert.match(both.body.error, /^read_project with slice reads that one slice and takes no view/);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.read_project }).length, sent);

  w.before.push((record) => {
    if (record.path === PEER_PATHS.read_project && record.body?.args) delete record.body.args.slice;
  });
  const older = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', slice: 's1' });
  assert.equal(older.status, 200, JSON.stringify(older.body));
  assert.deepEqual(older.body, byKey.body);
  const olderUnknown = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', slice: 'nope' });
  assert.equal(olderUnknown.status, 404, JSON.stringify(olderUnknown.body));
  assert.equal(olderUnknown.body.code, E.sliceNotFound);

  // An older home whose answer holds no slices: this relay says it could not.
  w.after.push((record, reply) => {
    if (record.path === PEER_PATHS.read_project && reply.body?.project) delete reply.body.milestones;
  });
  const empty = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince', slice: 's1' });
  assert.equal(empty.status, 409, JSON.stringify(empty.body));
  assert.equal(empty.body.code, CODES.unsupported);
  assert.match(empty.body.error, /is older and does not read one slice/);
});

test('an evidence correction from a paired relay asks the slices right on the caller; refused there, nothing is sent', async () => {
  const B = 'b'.repeat(40);
  const prepare = (w) => {
    w.oak.unlock('c-b', 'tin');
    const service = w.tin.parts.service();
    service.setSliceState(owner, 'quince', 's1', { state: 'in_progress' });
    service.setSliceState(owner, 'quince', 's1', { state: 'implemented', commit: 'a'.repeat(40), branch: 'impl' });
  };
  const w = world({ levels: { oak: { slices: 'always' } } });
  prepare(w);
  const fixed = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'implemented', commit: B, note: 'squash merge' });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
  assert.equal(fixed.body.done[0].corrected, true);
  assert.equal(JSON.parse(w.tin.slice(w.quince.id, 's1').implemented_json).commit, B);

  const refusing = world({ rightAnswer: { oak: { approved: false } } });
  prepare(refusing);
  const sent = refusing.sent({ path: PEER_PATHS.update_slice }).length;
  const refused = await refusing.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'implemented', commit: B, note: 'squash merge' });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, E.rightRequired);
  assert.deepEqual(refusing.oak.rightCards, ['slices']);
  assert.equal(refusing.sent({ path: PEER_PATHS.update_slice }).length, sent);
});

test('append_note on a paired home is signed with the calling relay alone there; an older home that drops it answers that it was not applied', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  const appended = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', append_note: 'Pruned the north side.' });
  assert.equal(appended.status, 200, JSON.stringify(appended.body));
  assert.deepEqual(appended.body.done.map((step) => step.step), ['append_note']);
  assert.match(w.tin.slice(w.quince.id, 's1').notes_md, /, agent on oak-test:_ Pruned the north side\.$/);

  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice && record.body?.args) delete record.body.args.append_note;
  });
  const older = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'in_progress', append_note: 'Taking it.' });
  assert.equal(older.status, 409, JSON.stringify(older.body));
  assert.equal(older.body.code, CODES.unsupported);
  assert.match(older.body.error, /^the home relay is older: append_note was not applied/);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'in_progress', 'the claim in the same call is made');
  assert.equal(w.tin.slice(w.quince.id, 's1').notes_md.includes('Taking it.'), false);
});

test('merged on a paired home is checked by the calling relay and marked there; an older home that drops it answers that it was not applied', async () => {
  const w = world();
  const B = 'b'.repeat(40);
  w.oak.unlock('c-b', 'tin');
  w.tin.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify({ url: 'https://example.com/quince.git', branch: 'main' }), w.quince.id);
  w.tin.db.prepare("UPDATE project_slices SET state = 'implemented' WHERE id = ?").run(w.s1.id);
  const marked = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', merged: { commit: B } });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  assert.deepEqual(marked.body.done.map((step) => step.step), ['merged']);
  const merged = JSON.parse(w.tin.slice(w.quince.id, 's1').merged_json);
  assert.equal(merged.commit, B);
  // The calling session has no checkout in this harness: the caller's check answers pending, and the mark is stored so.
  assert.deepEqual([merged.check.result, merged.check.reason, merged.check.relayId], ['pending', 'no_checkout', IDS.oak]);
  assert.equal(merged.by.relayId, IDS.oak);

  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice && record.body?.args) delete record.body.args.merged;
  });
  const older = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', notes: 'Pruned.', merged: { commit: B } });
  assert.equal(older.status, 409, JSON.stringify(older.body));
  assert.equal(older.body.code, CODES.unsupported);
  assert.match(older.body.error, /^the home relay is older: the merged mark was not applied/);
  assert.equal(w.tin.slice(w.quince.id, 's1').notes_md, 'Pruned.');
});

test('a backfill from a paired relay\'s agent goes through the pairing, waits on the home\'s card, and is booked when the owner confirms there', async () => {
  const w = world();
  const B = 'b'.repeat(40);
  w.oak.unlock('c-b', 'tin');
  w.tin.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify({ url: 'https://example.com/quince.git', branch: 'main' }), w.quince.id);
  const slices = [
    { milestone: 'm1', key: 'old1', title: 'Fence', state: 'merged', commit: B, branch: 'feat/fence', note: 'shipped last spring' },
    { milestone: 'm1', key: 'old2', title: 'Gate', state: 'implemented', commit: 'c'.repeat(40) },
  ];
  const filed = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', backfill: { slices } });
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  assert.deepEqual([filed.body.backfill.status, filed.body.backfill.count], ['pending', 2]);
  const sent = w.sent({ from: 'oak', to: 'tin', path: PEER_PATHS.update_project });
  assert.equal(sent.length, 1, 'one call');
  // The caller's relay checked the merged commit and sent the result; it has no checkout here: pending.
  assert.deepEqual(sent[0].body.backfillChecks.map((check) => check && [check.result, check.reason, check.relayId]), [['pending', 'no_checkout', IDS.oak]], 'the merged slice only, by its index');
  assert.equal(w.tin.slice(w.quince.id, 'old1'), undefined, 'nothing counts before the owner confirms');
  assert.deepEqual(w.oak.parts.backfillCard().items(), [], 'the card is the home\'s');
  const [item] = w.tin.parts.backfillCard().items();
  assert.deepEqual([item.slices.length, item.proposedBy.relayId], [2, IDS.oak]);
  const out = await w.tin.parts.backfillCard().answer({ projectId: item.projectId, backfillId: item.id, decision: 'confirm', version: item.version });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const fence = w.tin.slice(w.quince.id, 'old1');
  assert.equal(fence.state, 'implemented');
  assert.equal(JSON.parse(fence.implemented_json).relayId, IDS.oak);
  assert.equal(JSON.parse(fence.merged_json).check.result, 'pending', 'a pending check marks nothing checked');
  assert.equal(w.tin.slice(w.quince.id, 'old2').state, 'implemented');
  assert.equal(w.sent({ from: 'tin' }).length, 0, 'the home ran no call of its own');

  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_project && record.body?.args) delete record.body.args.backfill;
  });
  const older = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', backfill: { slices: [{ milestone: 'm1', key: 'old3', title: 'Path', commit: B }] } });
  assert.equal(older.status, 409, JSON.stringify(older.body));
  assert.equal(older.body.code, CODES.unsupported);
  assert.match(older.body.error, /the backfill was not applied/);
});

test('milestones.update on a paired home renames the milestone there; an older home that drops it answers that it was not applied', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  withMilestones(w);
  const renamed = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { update: [{ milestone: 'm2', key: 'm2-paths', title: 'Paths' }] } });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.deepEqual(renamed.body.done.map((step) => step.step), ['update_milestone']);
  const keys = () => w.tin.parts.service().readProject(w.quince.id).milestones.map((m) => m.key);
  assert.ok(keys().includes('m2-paths'));

  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_project && record.body?.args?.milestones) delete record.body.args.milestones.update;
  });
  const older = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { add: [{ key: 'm3', title: 'Harvest' }], update: [{ milestone: 'm2-paths', title: 'Gravel paths' }] } });
  assert.equal(older.status, 409, JSON.stringify(older.body));
  assert.equal(older.body.code, CODES.unsupported);
  assert.match(older.body.error, /^the home relay is older: milestones\.update was not applied/);
  assert.ok(keys().includes('m3'));
  assert.equal(w.tin.parts.service().readProject(w.quince.id).milestones.find((m) => m.key === 'm2-paths').title, 'Paths');
});

test('a rights-gated write: the card is the caller\'s; refused there, nothing is sent; the home offline, no card at all', async () => {
  const refusing = world({ rightAnswer: { oak: { approved: false } } });
  refusing.oak.unlock('c-b', 'tin');
  const refused = await refusing.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', notes: 'later' });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, E.rightRequired);
  assert.deepEqual(refusing.oak.rightCards, ['slices']);
  assert.equal(refusing.sent({ path: PEER_PATHS.update_slice }).length, 0);

  const w = world();
  w.oak.unlock('c-b', 'tin');
  w.offline.add('tin');
  const offline = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', notes: 'later' });
  assert.equal(offline.status, 503);
  assert.equal(offline.body.code, CODES.projectHomeOffline);
  assert.equal(offline.body.relayCode, CODES.offline);
  assert.equal(w.oak.rightCards.length, 0);
});

test('the cli token only reads a paired relay\'s projects', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  const cli = tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.cli });
  const write = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' }, { req: cli });
  assert.equal(write.body.code, E.readOnlyCaller);
  assert.equal(w.log.length, 0);
  const read = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince' }, { req: cli });
  assert.equal(read.status, 200);
});

// ─── A write sent once more ──────────────────────────────────────────────────

test('a write the home applied but whose answer was lost is sent again with the same id: one write', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  let dropped = 0;
  w.after.push((record) => {
    if (record.path === PEER_PATHS.update_slice && !dropped) {
      dropped += 1;
      throw new RemoteRelayError(CODES.offline, 'the answer was lost');
    }
  });
  const before = w.tin.history();
  const answer = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', notes: 'once' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.done[0].duplicate, true);
  assert.equal(w.tin.history(), before + 1);
  const writes = w.sent({ path: PEER_PATHS.update_slice });
  assert.equal(writes.length, 2);
  assert.equal(writes[0].body.writeId, writes[1].body.writeId);
});

// ─── Versions, an offline home, claims ──────────────────────────────────────

// The tracker level a relay's identity tells (the fixture's is 1).
function trackerLevel(w, name, level) {
  const identity = w[name].registry.selfIdentity;
  w[name].registry.selfIdentity = () => {
    const self = identity();
    return { ...self, remoteRelays: { ...self.remoteRelays, projects: level } };
  };
}

const queuedWrites = (w) => w.oak.db.prepare(`SELECT COUNT(*) AS n FROM project_outbox WHERE kind = 'write'`).get().n;
const claimRows = (w) => w.oak.db.prepare('SELECT home_relay_id, called_as, state FROM project_claim_releases ORDER BY called_as').all()
  .map((row) => [row.home_relay_id, row.called_as, row.state]);

test('a write\'s version goes to a home that checks it: a stale one is refused there, the current one is written', async () => {
  const w = world();
  trackerLevel(w, 'tin', PROJECTS_WITH_VERSIONS);
  w.oak.unlock('c-b', 'tin');
  const version = w.s1.version;
  const before = w.tin.history();
  const stale = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready', version: version + 1 });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, E.conflict);
  // The refusal carries the slice as it is now and says how to retry.
  assert.deepEqual([stale.body.details.slice.key, stale.body.details.slice.version, stale.body.details.slice.state], ['s1', version, 'planned']);
  assert.match(stale.body.error, new RegExp(`the slice as it is now is in details\\.slice: if your change still holds, retry with version ${version}\\. Nothing was changed\\.$`));
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'planned');
  assert.equal(w.tin.history(), before);
  const current = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready', version });
  assert.equal(current.status, 200, JSON.stringify(current.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'ready');
  assert.deepEqual(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).map((row) => row.body.args.version), [version + 1, version]);
  // update_project's steps carry their version too: a milestone change.
  const milestone = () => w.tin.parts.service().readProject(w.quince.id).milestones.find((m) => m.key === 'm1');
  const { version: milestoneVersion, title } = milestone();
  const beforeMilestone = w.tin.history();
  const staleMilestone = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { update: [{ milestone: 'm1', title: 'Digging', version: milestoneVersion + 1 }] } });
  assert.equal(staleMilestone.status, 409, JSON.stringify(staleMilestone.body));
  assert.equal(staleMilestone.body.code, E.conflict);
  assert.equal(milestone().title, title);
  assert.equal(w.tin.history(), beforeMilestone);
  const currentMilestone = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { update: [{ milestone: 'm1', title: 'Digging', version: milestoneVersion }] } });
  assert.equal(currentMilestone.status, 200, JSON.stringify(currentMilestone.body));
  assert.equal(milestone().title, 'Digging');
  assert.deepEqual(w.sent({ to: 'tin', path: PEER_PATHS.update_project }).map((row) => row.body.args.milestones.update[0].version), [milestoneVersion + 1, milestoneVersion]);
});

test('a write with a version to a home that does not check it: PROJECT_HOME_OUTDATED, nothing sent; without a version it goes', async () => {
  const w = world();
  trackerLevel(w, 'tin', PROJECTS_WITH_VERSIONS - 1);
  w.oak.unlock('c-b', 'tin');
  const before = w.tin.history();
  for (const [action, args] of [
    ['update_slice', { slice: 's1', state: 'ready', version: 1 }],
    ['update_slice', { slice: 's1', notes: 'later', version: 1 }],
    ['update_project', { name: 'Quince Walk', version: 1 }],
    ['update_project', { milestones: { update: [{ milestone: 'm1', title: 'Digging', version: 1 }] } }],
    ['update_project', { slices: { move: [{ slice: 's2', milestone: 'm1', version: 1 }] } }],
  ]) {
    const what = `${action} ${JSON.stringify(args)}`;
    const answer = await w.oak.run(action, { relay: 'tin-test', project: 'quince', ...args });
    assert.equal(answer.status, 409, `${what}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, CODES.projectHomeOutdated, what);
    assert.equal(answer.body.capability, PROJECTS_CAPABILITY, what);
    assert.match(answer.body.error, /runs an older OAR that does not check the version a write carries .*nothing was sent or changed/, what);
  }
  assert.equal(w.sent({ to: 'tin', method: 'POST' }).length, 0, 'nothing sent, not even the pre-read');
  assert.equal(w.oak.rightCards.length, 0);
  assert.equal(w.tin.history(), before);
  const plain = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'ready');
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice })[0].body.args.version, undefined);
});

test('a slice\'s target_branch to a home that does not know it: PROJECT_HOME_OUTDATED before anything is sent; a home that does stores it', async () => {
  const w = world();
  trackerLevel(w, 'tin', PROJECTS_WITH_SLICE_TARGET - 1);
  w.oak.unlock('c-b', 'tin');
  const before = w.tin.history();
  for (const [action, args] of [
    ['update_slice', { slice: 's1', target_branch: 'side/keep' }],
    ['update_slice', { slice: 's1', target_branch: '' }],
    ['update_slice', { slice: 's1', target_branch: 'side/keep', state: 'ready' }],
    ['update_project', { slices: { add: [{ milestone: 'm1', key: 's9', title: 'Hedge', target_branch: 'side/keep' }] } }],
  ]) {
    const what = `${action} ${JSON.stringify(args)}`;
    const answer = await w.oak.run(action, { relay: 'tin-test', project: 'quince', ...args });
    assert.equal(answer.status, 409, `${what}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, CODES.projectHomeOutdated, what);
    assert.match(answer.body.error, /does not know a slice's own target branch .*nothing was sent or changed/, what);
  }
  assert.equal(w.sent({ to: 'tin', method: 'POST' }).length, 0, 'nothing sent, not even the pre-read');
  assert.equal(w.oak.rightCards.length, 0);
  assert.equal(w.tin.history(), before);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'planned');

  trackerLevel(w, 'tin', PROJECTS_WITH_SLICE_TARGET);
  const set = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', target_branch: 'side/keep' });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(w.tin.slice(w.quince.id, 's1').target_branch, 'side/keep');
});

test('a home that does not answer: PROJECT_HOME_OFFLINE (503) with its name and when it was last seen, for a write and a read; nothing queued', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  w.oak.entry('tin').lastSeenAt = '2026-11-30T09:00:00.000Z';
  w.offline.add('tin');
  const before = w.tin.history();
  const write = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'in_progress' });
  assert.equal(write.status, 503, JSON.stringify(write.body));
  assert.equal(write.body.code, CODES.projectHomeOffline);
  assert.equal(write.body.relayCode, CODES.offline);
  assert.equal(write.body.relay, 'tin-test');
  assert.equal(write.body.details.homeRelayId, IDS.tin);
  assert.equal(write.body.details.lastSeenAt, '2026-11-30T09:00:00.000Z');
  assert.equal(write.body.details.outcome, undefined);
  assert.equal(write.body.details.writeId, undefined);
  assert.match(write.body.error, /Relay "tin-test", the project's home, is offline \(last seen 2026-11-30T09:00:00\.000Z\)\. Nothing was sent or changed, and nothing waits in a queue/);
  assert.equal(queuedWrites(w), 0);
  assert.deepEqual(claimRows(w), [], 'a claim that never left is not noted');

  const read = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince' });
  assert.equal(read.status, 503, JSON.stringify(read.body));
  assert.equal(read.body.code, CODES.projectHomeOffline);
  assert.equal(read.body.relayCode, CODES.offline);
  assert.equal(read.body.details.homeRelayId, IDS.tin);
  assert.equal(read.body.details.lastSeenAt, '2026-11-30T09:00:00.000Z');
  assert.match(read.body.error, /is offline \(last seen [^)]+\)\. Nothing was read/);

  // A relay never seen says so.
  delete w.oak.entry('tin').lastSeenAt;
  const unseen = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(unseen.body.code, CODES.projectHomeOffline);
  assert.equal(unseen.body.details.lastSeenAt, null);
  assert.match(unseen.body.error, /is offline \(not seen yet\)/);
  assert.equal(queuedWrites(w), 0);
  assert.equal(w.sent({ to: 'tin', method: 'POST' }).length, 0);
  assert.equal(w.tin.history(), before);
});

test('a write whose answer is lost on both tries: an update_slice is queued under its write id with an unknown outcome; the claim is noted; an update_project behind it is refused until the queue is out', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  w.after.push((record) => {
    if (record.path === PEER_PATHS.update_slice || record.path === PEER_PATHS.update_project) throw new RemoteRelayError(CODES.offline, 'the answer was lost');
  });
  const answer = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'in_progress' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const writes = w.sent({ path: PEER_PATHS.update_slice });
  assert.equal(writes.length, 2, 'once, and once more under the same id');
  assert.equal(writes[0].body.writeId, writes[1].body.writeId);
  const { note, ...rest } = answer.body;
  assert.deepEqual(rest, {
    ok: true,
    relay: 'tin-test',
    status: 'queued',
    applied: null,
    outcome: 'unknown',
    writeId: writes[0].body.writeId,
    queued: { projectId: w.quince.id, sliceId: w.tin.slice(w.quince.id, 's2').id, sliceKey: 's2', state: 'in_progress' },
  });
  assert.match(note, /did not answer after this update was sent: it may already be applied there/);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'in_progress', 'the home took it');
  assert.equal(queuedWrites(w), 1);
  assert.deepEqual(claimRows(w), [[IDS.tin, 'c-b', 'claimed']]);

  const project = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', goal: 'More fruit' });
  assert.equal(project.status, 503, JSON.stringify(project.body));
  assert.equal(project.body.code, CODES.offline);
  assert.equal(project.body.status, undefined, 'not queued');
  assert.equal(queuedWrites(w), 1);
});

test('a claim the home answered is noted for its session\'s end; another session\'s claim of it is refused and not noted, nor is another move', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  w.oak.unlock('c-other', 'tin');
  const ready = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.deepEqual(claimRows(w), []);
  const claim = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'in_progress' });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  assert.deepEqual(claimRows(w), [[IDS.tin, 'c-b', 'claimed']]);
  const taken = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's2', state: 'in_progress' }, { conversationId: 'c-other' });
  assert.equal(taken.status, 409, JSON.stringify(taken.body));
  assert.equal(taken.body.code, E.claimed);
  assert.deepEqual(claimRows(w), [[IDS.tin, 'c-b', 'claimed']]);
});

// ─── A project that moved ────────────────────────────────────────────────────

test('a project that moves during the write: sent once more to its new home with the same id; the refs follow', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  w.oak.unlock('c-b', 'elm');
  ownQuince(w, 'c-other');
  w.oak.setRef('c-other', { ...w.oak.ref('c-other'), unverified: true });
  let moved = false;
  w.before.push((record) => {
    if (record.to === 'tin' && record.path === PEER_PATHS.update_slice && !moved) {
      moved = true;
      moveProject(w, 'quince', 'tin', 'elm');
    }
  });
  const answer = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.relay, 'elm-test');
  const writes = w.sent({ path: PEER_PATHS.update_slice });
  assert.deepEqual(writes.map((row) => row.to), ['tin', 'elm']);
  assert.equal(writes[0].body.writeId, writes[1].body.writeId);
  assert.equal(w.elm.slice(w.quince.id, 's1').state, 'ready');
  const actor = w.elm.lastActor();
  assert.equal(actor.relayId, IDS.oak);
  assert.equal(actor.conversationId, 'c-b');
  assert.equal(w.oak.ref('c-other').homeRelayId, IDS.elm);
  assert.equal(w.oak.ref('c-other').unverified, true, 'the write\'s answer did not show its slice');
  assert.equal(w.sent({ from: 'tin' }).length, 0, 'the old home passed nothing on');
  assert.equal(w.sent({ from: 'elm' }).length, 0);
});

test('a project that moved before the call is read and written on its new home', async () => {
  const w = world();
  ownQuince(w);
  w.oak.unlock('c-b', 'tin');
  moveProject(w, 'quince', 'tin', 'elm');
  // elm is not opened here: the session's own project there is in reach.
  const answer = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
  assert.equal(w.elm.slice(w.quince.id, 's1').state, 'ready');

  // A read by key goes to the new home by the project's id.
  const r = world();
  ownQuince(r);
  ownQuince(r, 'c-other');
  r.oak.setRef('c-other', { ...r.oak.ref('c-other'), unverified: true });
  r.oak.unlock('c-b', 'tin');
  moveProject(r, 'quince', 'tin', 'elm');
  const read = await r.oak.run('read_project', { relay: 'tin-test', project: 'quince' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(r.sent({ to: 'elm', path: PEER_PATHS.read_project }).map((row) => row.body.args.project), [r.quince.id]);
  assert.equal(r.oak.ref('c-b').homeRelayId, IDS.elm);
  // The new home's view showed the slice: checked now.
  assert.deepEqual(r.oak.ref('c-other'), { homeRelayId: IDS.elm, projectId: r.quince.id, sliceId: r.s1.id });
});

test('a move the new home does not answer for changes no ref; a move to an unpaired relay answers PROJECT_HOME_UNPAIRED', async () => {
  const w = world();
  ownQuince(w);
  w.oak.unlock('c-b', 'tin');
  w.oak.unlock('c-b', 'elm');
  moveProject(w, 'quince', 'tin', 'elm', { copy: false });
  const lost = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' });
  assert.equal(lost.body.code, E.notFound);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin);

  // A new home that only refuses the call's input has not looked the
  // project up: no ref follows.
  const bad = world();
  ownQuince(bad);
  moveProject(bad, 'quince', 'tin', 'elm');
  bad.after.push((record, reply) => {
    if (record.to === 'elm' && record.method === 'POST') Object.assign(reply, { status: 400, body: { ok: false, code: CODES.invalidInput, error: 'bad input' } });
  });
  const invalid = await bad.oak.run('read_project', { relay: 'tin-test', project: bad.quince.id });
  assert.equal(invalid.body.code, CODES.invalidInput);
  assert.equal(bad.oak.ref('c-b').homeRelayId, IDS.tin);

  const far = world();
  ownQuince(far);
  far.oak.unlock('c-b', 'tin');
  moveProject(far, 'quince', 'tin', 'elm', { copy: false, toId: 'relay-far-id' });
  const refused = await far.oak.run('read_project', { relay: 'tin-test', project: far.quince.id });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, CODES.projectHomeUnpaired);
  assert.equal(refused.body.details.homeRelayId, 'relay-far-id');
  assert.equal(far.oak.ref('c-b').homeRelayId, IDS.tin);
  assert.equal(far.sent({ to: 'elm' }).length, 0);
});

test('after a move the new home\'s read-only pairing refuses update_slice and update_project: nothing sent there', async () => {
  for (const [action, args] of [
    ['update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' }],
    ['update_project', { relay: 'tin-test', project: 'quince', goal: 'More fruit' }],
  ]) {
    const w = world({ permissions: { 'oak>elm': 'read' }, levels: { oak: { slices: 'always' } } });
    ownQuince(w);
    w.oak.unlock('c-b', 'tin');
    w.oak.unlock('c-b', 'elm');
    moveProject(w, 'quince', 'tin', 'elm');
    const answer = await w.oak.run(action, args);
    assert.equal(answer.status, 403, `${action}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, CODES.forbidden, action);
    assert.equal(answer.body.relay, 'elm-test', action);
    assert.equal(w.sent({ to: 'elm' }).length, 0, action);
    assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin, action);
    assert.equal(w.oak.rightCards.length, 0, action);
  }
});

test('a move that names another project is not followed: no request to that relay, no ref changed', async () => {
  for (const [action, args] of [
    ['read_project', { relay: 'tin-test', project: 'quince' }],
    ['update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'ready' }],
  ]) {
    const w = world();
    ownQuince(w);
    w.after.push((record, reply) => {
      if (record.to === 'tin' && record.method === 'POST') {
        Object.assign(reply, { status: 409, body: { ok: false, code: E.moved, error: 'the project moved', details: { projectId: w.plum.id, homeRelayId: IDS.elm } } });
      }
    });
    const answer = await w.oak.run(action, args);
    assert.equal(answer.status, 409, action);
    assert.equal(answer.body.code, E.moved, action);
    assert.equal(w.sent({ to: 'elm' }).length, 0, action);
    assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin, action);
  }
});

test('a move that names the session\'s own project is not followed for a call that named another one', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  ownQuince(w);
  w.oak.unlock('c-b', 'tin');
  const before = w.oak.ref('c-b');
  w.after.push((record, reply) => {
    if (record.to === 'tin' && record.method === 'POST') {
      Object.assign(reply, { status: 409, body: { ok: false, code: E.moved, error: 'the project moved', details: { projectId: w.quince.id, homeRelayId: IDS.elm } } });
    }
  });
  const answer = await w.oak.run('update_slice', { relay: 'tin-test', project: w.plum.id, slice: 's1', state: 'ready' });
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.moved);
  assert.equal(w.sent({ to: 'elm' }).length, 0);
  assert.deepEqual(w.oak.ref('c-b'), before);
  assert.equal(w.oak.rightCards.length, 0);
});

test('a move to a relay that is locked here and holds no project of this session is not followed', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  ownQuince(w, 'c-other');
  moveProject(w, 'quince', 'tin', 'elm');
  const answer = await w.oak.run('read_project', { relay: 'tin-test', project: 'quince' });
  assert.equal(answer.body.code, E.moved);
  assert.equal(w.sent({ to: 'elm' }).length, 0);
  assert.equal(w.oak.ref('c-other').homeRelayId, IDS.tin);
});

test('a move of the project the call named by id stops at the new relay\'s lock: nothing sent there, no ref changed', async () => {
  // Only the session's own project there carries the reach over; c-b's is
  // plum, the call names quince.
  const w = world();
  w.oak.setRef('c-b', { homeRelayId: IDS.tin, projectId: w.plum.id });
  w.oak.unlock('c-b', 'tin');
  ownQuince(w, 'c-other');
  moveProject(w, 'quince', 'tin', 'elm');
  const locked = await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id });
  assert.equal(locked.status, 403, JSON.stringify(locked.body));
  assert.equal(locked.body.code, CODES.locked);
  assert.equal(w.sent({ to: 'elm' }).length, 0);
  assert.equal(w.oak.ref('c-other').homeRelayId, IDS.tin);

  // The same call once that relay is open here goes on to it.
  w.oak.unlock('c-b', 'elm');
  const open = await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id });
  assert.equal(open.status, 200, JSON.stringify(open.body));
  assert.equal(open.body.relay, 'elm-test');
  assert.equal(w.oak.ref('c-other').homeRelayId, IDS.elm);
});

test('PROJECT_INVALID from the new relay after a move changes no ref', async () => {
  for (const action of ['read_project', 'update_slice']) {
    const w = world();
    ownQuince(w);
    w.oak.setRef('c-other', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, unverified: true });
    moveProject(w, 'quince', 'tin', 'elm');
    w.after.push((record, reply) => {
      if (record.to === 'elm' && record.method === 'POST') Object.assign(reply, { status: 400, body: { ok: false, code: E.invalid, error: 'bad field' } });
    });
    const args = action === 'read_project' ? { relay: 'tin-test', project: w.quince.id } : { relay: 'tin-test', project: w.quince.id, slice: 's1', state: 'ready' };
    const answer = await w.oak.run(action, args);
    assert.equal(answer.body.code, E.invalid, `${action} ${JSON.stringify(answer.body)}`);
    assert.ok(w.sent({ to: 'elm', method: 'POST' }).length > 0, action);
    assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin, action);
    assert.deepEqual(w.oak.ref('c-other'), { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, unverified: true }, action);
  }
});

test('list_projects "all": the list request gets only what is left of one 5 s deadline after the identity', async () => {
  const realNow = Date.now;
  try {
    for (const [spent, asked] of [[4000, true], [6000, false]]) {
      const w = world();
      w.oak.unlock('c-all', 'elm');
      let shift = 0;
      Date.now = () => realNow() + shift;
      w.before.push((record) => {
        if (record.to === 'elm' && record.method === 'GET') shift = spent;
      });
      const answer = await w.oak.run('list_projects', { relay: 'all' }, { conversationId: 'c-all' });
      Date.now = realNow;
      const elm = answer.body.relays.find((row) => row.relay === 'elm-test');
      const identity = w.sent({ to: 'elm', method: 'GET' });
      const lists = w.sent({ to: 'elm', method: 'POST' });
      assert.equal(identity.length, 1, `${spent}`);
      assert.equal(identity[0].timeoutMs, 5000, `${spent}`);
      if (asked) {
        assert.equal(lists.length, 1);
        assert.ok(lists[0].timeoutMs > 0 && lists[0].timeoutMs <= 1000, `the time left: ${lists[0].timeoutMs}`);
        assert.deepEqual(elm.projects.map((row) => row.key), ['larch']);
      } else {
        assert.equal(lists.length, 0, 'no time left: not asked');
        assert.equal(elm.unavailable, 'unavailable');
      }
    }
  } finally {
    Date.now = realNow;
  }
});

// ─── list_projects "all", an older relay ─────────────────────────────────────

test('list_projects "all": this relay, the open ones and the own project; a locked relay is neither asked nor named', async () => {
  const w = world();
  w.oak.unlock('c-all', 'elm');
  w.oak.unlock('c-all', 'pine');
  const answer = await w.oak.run('list_projects', { relay: 'all' }, { conversationId: 'c-all' });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.relays.map((row) => row.relay), ['oak-test', 'elm-test', 'pine-test']);
  assert.equal(answer.body.relays[0].self, true);
  assert.deepEqual(answer.body.relays[1].projects.map((row) => row.key), ['larch']);
  assert.equal(answer.body.relays[2].unavailable, 'unavailable (OAR too old)');
  assert.equal(w.sent({ to: 'tin' }).length, 0);
  assert.ok(!JSON.stringify(answer.body).includes('tin-test'));
  assert.ok(!JSON.stringify(answer.body).includes(IDS.tin));

  ownQuince(w, 'c-all');
  const own = await w.oak.run('list_projects', { relay: 'all' }, { conversationId: 'c-all' });
  const tin = own.body.relays.find((row) => row.relay === 'tin-test');
  assert.deepEqual(tin.projects.map((row) => row.key), ['quince']);
  assert.equal('totals' in tin, false);
  w.offline.add('elm');
  const later = await w.oak.run('list_projects', { relay: 'all' }, { conversationId: 'c-all' });
  const elm = later.body.relays.find((row) => row.relay === 'elm-test');
  assert.equal(elm.unavailable, 'unavailable');
  assert.deepEqual(elm.projects.map((row) => row.key), ['larch'], 'the last list it answered');
});

test('the kept list of a relay that does not answer shows a conversation only what a live answer would', async () => {
  const w = world();
  w.elm.parts.service().createProject(owner, { key: 'birch', name: 'Birch Copse' });
  const larch = w.elm.project('larch');
  w.oak.entry('elm').lastSeenAt = '2020-01-01T00:00:00.000Z';
  w.oak.unlock('c-all', 'elm');
  const live = await w.oak.run('list_projects', { relay: 'all' }, { conversationId: 'c-all' });
  assert.deepEqual(live.body.relays.find((row) => row.relay === 'elm-test').projects.map((row) => row.key).sort(), ['birch', 'larch']);
  w.offline.add('elm');
  w.oak.setRef('c-b', { homeRelayId: IDS.elm, projectId: larch.id });
  const own = await w.oak.run('list_projects', { relay: 'all' }, { conversationId: 'c-b' });
  const kept = own.body.relays.find((row) => row.relay === 'elm-test');
  assert.equal(kept.unavailable, 'unavailable');
  assert.deepEqual(kept.projects.map((row) => row.key), ['larch'], 'the own project only');
  assert.notEqual(kept.lastSeen, '2020-01-01T00:00:00.000Z');
  assert.ok(Date.parse(kept.lastSeen) > Date.parse('2025-01-01T00:00:00.000Z'), 'when the kept list was read');
  const none = await w.oak.run('list_projects', { relay: 'all' }, { conversationId: 'c-none' });
  assert.ok(!JSON.stringify(none.body).includes('elm-test'), 'a locked relay is not named');
  const open = await w.oak.run('list_projects', { relay: 'all' }, { conversationId: 'c-all' });
  assert.deepEqual(open.body.relays.find((row) => row.relay === 'elm-test').projects.map((row) => row.key).sort(), ['birch', 'larch']);
});

test('a ref stored unchecked is checked by an answer of its home that covers its slice', async () => {
  // [action, args, the ref's slice ('s1', 's2', none or one not in the project), checked]
  const GONE = 'slc_gone_from_quince';
  const cases = [
    ['read_project', { project: 'quince' }, 's1', true],
    ['next_slice', { project: 'quince' }, 's2', true],
    ['next_slice', { project: 'quince' }, null, true],
    ['list_projects', { relay: 'tin-test' }, null, true],
    ['list_projects', { relay: 'all' }, null, true],
    ['next_slice', { project: 'quince' }, 's1', false],
    ['list_projects', { relay: 'tin-test' }, 's1', false],
    ['list_projects', { relay: 'all' }, 's1', false],
    ['read_project', { project: 'quince' }, GONE, false],
    ['next_slice', { project: 'quince' }, GONE, false],
    ['list_projects', { relay: 'tin-test' }, GONE, false],
    ['list_projects', { relay: 'all' }, GONE, false],
  ];
  for (const [action, args, slice, checked] of cases) {
    const w = world();
    const sliceId = slice === GONE ? GONE : slice ? w[slice].id : null;
    w.oak.setRef('c-b', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId, unverified: true });
    const label = `${action} ${args.relay || ''} ${slice || 'no slice'}`;
    const answer = await w.oak.run(action, args);
    assert.equal(answer.status, 200, `${label} ${JSON.stringify(answer.body)}`);
    const after = w.oak.ref('c-b');
    assert.deepEqual([after.homeRelayId, after.projectId, after.sliceId ?? null], [IDS.tin, w.quince.id, sliceId], label);
    assert.equal(after.unverified === true, !checked, label);
  }
});

// A turn booked on oak under the ids of a session's link.
function bookTurn(w, turnId, { projectId, sliceId = null }) {
  w.oak.db.prepare(`INSERT INTO project_usage_turns (turn_id, run_id, model, home_relay_id, project_id, slice_id, at, day, input_tokens, filed_at)
    VALUES (?, 'run-1', 'model-a', ?, ?, ?, '2026-12-01T09:00:00.000Z', '2026-12-01', 10, '2026-12-01T09:00:00.000Z')`).run(turnId, IDS.tin, projectId, sliceId);
}
const usageWarnings = (answer) => (Array.isArray(answer.body.warnings) ? answer.body.warnings : []).filter((warning) => warning.kind === USAGE_WARNING_KIND);

test('usage_unattributed here: turns booked under an unchecked link with a wrong id warn in read_project; a good link is checked by the read and warns of nothing', async () => {
  const GONE = 'slc_gone_from_quince';
  const w = world();
  const setAt = '2026-12-01T08:00:00.000Z';
  w.oak.setRef('c-b', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: GONE, setAt, unverified: true });
  // No turn booked yet: nothing is lost, nothing is said.
  assert.deepEqual(usageWarnings(await w.oak.run('read_project', { project: 'quince' })), []);
  bookTurn(w, 'turn-1', { projectId: w.quince.id, sliceId: GONE });
  bookTurn(w, 'turn-2', { projectId: w.quince.id, sliceId: GONE });
  const read = await w.oak.run('read_project', { project: 'quince' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(usageWarnings(read), [{
    kind: USAGE_WARNING_KIND,
    since: setAt,
    text: `Usage on this relay is booked under a project link that is not checked or not known: project ${w.quince.id}, slice ${GONE}: 2 turns (${USAGE_LINK_UNCHECKED}).`,
  }]);
  // The compact view counts it by kind.
  const compact = await w.oak.run('read_project', { project: 'quince', view: 'compact' });
  assert.equal(compact.body.warnings.kinds[USAGE_WARNING_KIND], 1, JSON.stringify(compact.body.warnings));
  assert.equal(compact.body.warnings.count, Object.values(compact.body.warnings.kinds).reduce((sum, n) => sum + n, 0));
  // A wrong project id: the home is never asked for it, so the read of any project there says it.
  w.oak.setRef('c-other', { homeRelayId: IDS.tin, projectId: 'prj_typo', setAt, unverified: true });
  bookTurn(w, 'turn-3', { projectId: 'prj_typo' });
  const both = usageWarnings(await w.oak.run('read_project', { project: 'quince' }));
  assert.equal(both.length, 1);
  // Listed by project id (quince's is made at random).
  const named = [[w.quince.id, `project ${w.quince.id}, slice ${GONE}: 2 turns (${USAGE_LINK_UNCHECKED})`], ['prj_typo', `project prj_typo: 1 turn (${USAGE_LINK_UNCHECKED})`]]
    .sort(([one], [two]) => (one < two ? -1 : 1)).map(([, part]) => part);
  assert.equal(both[0].text, `Usage on this relay is booked under project links that are not checked or not known: ${named.join('; ')}.`);
  // Ids, counts and codes only.
  assert.ok(!JSON.stringify(both).includes(PROJECT_NAME));
  assert.ok(!JSON.stringify(both).includes('c-b'));

  // A good link stored unchecked, with turns: the read checks it, and warns of nothing.
  const good = world();
  good.oak.setRef('c-b', { homeRelayId: IDS.tin, projectId: good.quince.id, sliceId: good.s1.id, setAt, unverified: true });
  bookTurn(good, 'turn-1', { projectId: good.quince.id, sliceId: good.s1.id });
  assert.equal(uncheckedUsageLinks(good.oak.db, { homeRelayId: IDS.tin }).length, 1, 'unchecked until the home answers');
  assert.deepEqual(usageWarnings(await good.oak.run('read_project', { project: 'quince' })), []);
  assert.equal(good.oak.ref('c-b').unverified, undefined);
  assert.deepEqual(uncheckedUsageLinks(good.oak.db, { homeRelayId: IDS.tin }), []);
});

test('usage_unattributed here leaves out a link a new session inherited while the home has not answered for it: it settles by itself, and the same link without the mark is counted', async () => {
  const w = world();
  ownQuince(w);
  const setAt = '2026-12-01T08:00:00.000Z';
  w.oak.setRef('c-other', { homeRelayId: IDS.tin, projectId: 'prj_typo', setAt, unverified: true, inherited: true });
  bookTurn(w, 'turn-1', { projectId: 'prj_typo' });
  assert.deepEqual(uncheckedUsageLinks(w.oak.db, { homeRelayId: IDS.tin }), []);
  const waiting = await w.oak.run('read_project', { project: 'quince' });
  assert.equal(waiting.status, 200, JSON.stringify(waiting.body));
  assert.deepEqual(usageWarnings(waiting), []);
  assert.equal(w.oak.ref('c-other').inherited, true);
  // The same link of that session set by hand is counted.
  w.oak.setRef('c-other', { homeRelayId: IDS.tin, projectId: 'prj_typo', setAt, unverified: true });
  const read = await w.oak.run('read_project', { project: 'quince' });
  assert.equal(usageWarnings(read).length, 1, JSON.stringify(read.body));
});

test('usage_unattributed here clears when the link is corrected, and names only the home the link is toward', async () => {
  const w = world();
  w.oak.unlock('c-b', 'elm');
  w.oak.setRef('c-b', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: 'slc_gone_from_quince', unverified: true });
  bookTurn(w, 'turn-1', { projectId: w.quince.id, sliceId: 'slc_gone_from_quince' });
  assert.equal(usageWarnings(await w.oak.run('read_project', { project: 'quince' })).length, 1);
  // Another home's project read from here: the link is not toward it.
  const larch = await w.oak.run('read_project', { relay: 'elm-test', project: 'larch' });
  assert.equal(larch.status, 200, JSON.stringify(larch.body));
  assert.deepEqual(usageWarnings(larch), []);
  // Corrected: the session's link names a slice the project has.
  w.oak.setRef('c-b', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
  assert.deepEqual(usageWarnings(await w.oak.run('read_project', { project: 'quince' })), []);
});

test('after a move, the refs follow checked when next_slice on the new home names their slice', async () => {
  const w = world();
  for (const id of ['c-b', 'c-other']) w.oak.setRef(id, { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s2.id, unverified: true });
  moveProject(w, 'quince', 'tin', 'elm');
  const answer = await w.oak.run('next_slice', { project: 'quince' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.slice.id, w.s2.id);
  for (const id of ['c-b', 'c-other']) {
    assert.deepEqual(w.oak.ref(id), { homeRelayId: IDS.elm, projectId: w.quince.id, sliceId: w.s2.id }, id);
  }
});

test('a write checks a ref stored unchecked through the slices its pre-read showed', async () => {
  const w = world();
  w.oak.setRef('c-b', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, unverified: true });
  const answer = await w.oak.run('update_slice', { project: 'quince', slice: 's2', state: 'in_progress' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.read_project }).length, 2, 'the key\'s read and the pre-read; no read_project of the agent');
  assert.deepEqual(w.oak.ref('c-b'), { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
});

test('the home\'s handler records the key\'s relay, whatever relay the body\'s origin names', async () => {
  const w = world();
  const peer = createProjectPeer({ parts: w.tin.parts, registry: w.tin.registry, selfName: async () => 'tin-test', logger: quiet });
  const answer = await peer.handle({
    action: 'update_slice',
    req: tagPrincipal({ headers: {}, body: peerWrite(w, { writeId: 'w-direct', origin: { relayId: IDS.elm, relayName: 'elm-test', conversationId: 'c-b' } }) }, peerPrincipal(w.tin.entry('oak'))),
    inbound: { inboundEnabled: () => true },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const actor = w.tin.lastActor();
  assert.equal(actor.relayId, IDS.oak);
  assert.equal(actor.relayName, 'oak-test');
  assert.deepEqual(w.tin.db.prepare('SELECT write_id FROM project_write_results').all().map((row) => row.write_id), [`${IDS.oak}:w-direct.1`]);
});

test('a paired agent\'s read names no session of a third relay: claims, history, notes, next_slice and refusals; the home\'s and its own stay', async () => {
  const w = world();
  const service = w.tin.parts.service();
  const on = (name, conversationId) => ({ kind: 'peer', relayId: IDS[name], relayName: `${name}-test`, conversationId, rights: ['slices'] });
  const here = { kind: 'agent', relayId: IDS.tin, relayName: 'tin-test', conversationId: 'c-here', rights: ['slices'] };
  const oldNote = '_2026-11-30 09:00Z, agent c-elm-old on elm-test:_ Old.';
  service.editSlice(owner, 'quince', 's1', { notes: oldNote });
  service.setSliceState(owner, 'quince', 's1', { state: 'ready' });
  service.setSliceState(on('elm', 'c-elm'), 'quince', 's1', { state: 'in_progress' });
  service.appendSliceNote(on('elm', 'c-elm'), 'quince', 's1', 'Dug.');
  service.addSlice(owner, 'quince', { milestone: 'm1', key: 's3', title: 'Stakes', state: 'ready' });
  service.setSliceState(on('oak', 'c-oak'), 'quince', 's3', { state: 'in_progress' });
  service.addSlice(owner, 'quince', { milestone: 'm1', key: 's4', title: 'Water', state: 'ready' });
  service.setSliceState(here, 'quince', 's4', { state: 'in_progress' });
  service.editSlice(owner, 'quince', 's2', { notes: oldNote });
  const before = JSON.stringify(service.readProject('quince'));
  const peer = createProjectPeer({ parts: w.tin.parts, registry: w.tin.registry, selfName: async () => 'tin-test', logger: quiet });
  // The viewer is the key's relay, whatever relay the body names.
  const ask = (action, args, extra = {}) => peer.handle({
    action,
    req: tagPrincipal({ headers: {}, body: { args, origin: { relayId: IDS.elm, relayName: 'elm-test', conversationId: 'c-b' }, ...extra } }, peerPrincipal(w.tin.entry('oak'))),
    inbound: { inboundEnabled: () => true },
  });
  const full = await ask('read_project', { project: 'quince' });
  assert.equal(full.status, 200, JSON.stringify(full.body));
  const slices = Object.fromEntries(full.body.milestones[0].slices.map((slice) => [slice.key, slice]));
  assert.deepEqual([slices.s1.claimed.relayId, slices.s1.claimed.conversationId], [IDS.elm, null]);
  assert.equal(slices.s3.claimed.conversationId, 'c-oak', 'the viewer\'s own');
  assert.equal(slices.s4.claimed.conversationId, 'c-here', 'the home\'s');
  assert.match(slices.s1.notes, /^_2026-11-30 09:00Z, agent on elm-test:_ Old\.\n\n_[^_\n]+, agent on elm-test:_ Dug\.$/);
  for (const answer of [full, await ask('read_project', { project: 'quince', slice: 's1' }), await ask('read_project', { project: 'quince', view: 'compact' }), await ask('next_slice', { project: 'quince' })]) {
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.doesNotMatch(JSON.stringify(answer.body), /c-elm/);
  }
  const one = await ask('read_project', { project: 'quince', slice: 's1' });
  assert.deepEqual(one.body.slice.claimer, { session: null, relay: IDS.elm });
  assert.match(JSON.stringify(full.body.history), /c-here/);
  // A refusal: the conflict names the third relay's change by its relay alone.
  const stale = await ask('update_slice', { project: w.quince.id, slice: 's1', notes: 'x', version: 1 }, { writeId: 'w-stale', projectRightsAllowed: ['slices'] });
  assert.equal(stale.body.code, E.conflict, JSON.stringify(stale.body));
  assert.doesNotMatch(JSON.stringify(stale.body), /c-elm/);
  assert.match(stale.body.error, /a session on relay "elm-test"/);
  // The home's own read is as it was, every session and the stored notes kept.
  const local = JSON.stringify(service.readProject('quince'));
  assert.equal(local, before);
  assert.match(local, /"conversationId":"c-elm"/);
  assert.ok(local.includes(JSON.stringify(oldNote).slice(1, -1)));
});

test('the other peer actions answer a paired relay no session of a third relay: re-check, activity, claims, moves and reopen notices', async () => {
  const w = world();
  const { parts } = w.tin;
  const service = parts.service();
  const elm = { kind: 'peer', relayId: IDS.elm, relayName: 'elm-test', conversationId: 'c-elm', rights: ['slices'] };
  service.setSliceState(owner, 'quince', 's1', { state: 'ready' });
  service.setSliceState(elm, 'quince', 's1', { state: 'in_progress' });
  service.appendSliceNote(elm, 'quince', 's1', 'Dug.');
  addConversation(w.tin.db, 'c-elm');
  const s1 = w.tin.slice(w.quince.id, 's1');
  const handlers = {
    ...createProjectRecheck({ parts, outbox: null, logger: quiet }).handlers,
    ...createProjectActivityHandlers({ parts, logger: quiet }),
    ...createProjectClaimRelease({ parts, logger: quiet }).handlers,
    ...createProjectMove({ parts, db: w.tin.db, registry: w.tin.registry, logger: quiet }).handlers,
    ...createProjectReopenHandlers({ parts }),
  };
  const peer = createProjectPeer({ parts, registry: w.tin.registry, selfName: async () => 'tin-test', handlers, logger: quiet });
  const ask = (action, body) => peer.handle({
    action,
    req: tagPrincipal({ headers: {}, body: { origin: { relayId: IDS.oak, relayName: 'oak-test', conversationId: 'c-b' }, ...body } }, peerPrincipal(w.tin.entry('oak'))),
    inbound: { inboundEnabled: () => true },
  });
  const moveId = `mov_${'a'.repeat(24)}`;
  const calls = [
    ['check_commit', { projectId: w.quince.id, sliceId: s1.id }],
    ['commit_check_result', { writeId: 'w-recheck', args: { project: w.quince.id, slice: s1.id }, commit: 'a'.repeat(40), check: { result: 'ok', checkedAt: AT } }],
    ['project_activity', { args: { projectId: w.quince.id, homeRelayId: IDS.oak, claimers: ['c-oak-claim'] } }],
    ['release_claims', { args: { conversationId: 'c-elm', calledAs: 'c-elm' } }],
    ['import_project', { moveId, project: {} }],
    ['move_status', { moveId }],
    ['move_check', { moveId, step: 'accept' }],
    ['project_reopened', { args: { projectId: w.quince.id, sliceId: s1.id, conversationId: 'c-elm', state: 'in_progress', homeRelayId: IDS.oak } }],
  ];
  const statuses = {};
  for (const [action, body] of calls) {
    const answer = await ask(action, body);
    statuses[action] = answer.status;
    assert.doesNotMatch(JSON.stringify(answer.body), /c-elm/, `${action}: ${JSON.stringify(answer.body)}`);
  }
  // Each reached its handler: answered, or refused by it (no re-check held, no import).
  assert.deepEqual(statuses, { check_commit: 404, commit_check_result: 200, project_activity: 200, release_claims: 200, import_project: 409, move_status: 200, move_check: 200, project_reopened: 200 });
  // Nothing of elm's changed: its claim and note stay as they were.
  const after = w.tin.slice(w.quince.id, 's1');
  assert.equal(after.state, 'in_progress');
  assert.match(JSON.stringify(service.readProject('quince')), /"conversationId":"c-elm"/);
});

test('a relay without the tracker: REMOTE_RELAY_UNSUPPORTED naming the capability, nothing else sent', async () => {
  const w = world();
  w.oak.unlock('c-b', 'pine');
  for (const [action, args] of [
    ['read_project', { relay: 'pine-test', project: 'quince' }],
    ['update_slice', { relay: 'pine-test', project: 'quince', slice: 's1', state: 'ready' }],
  ]) {
    const answer = await w.oak.run(action, args);
    assert.equal(answer.status, 409, action);
    assert.equal(answer.body.code, CODES.unsupported);
    assert.equal(answer.body.capability, PROJECTS_CAPABILITY);
  }
  assert.deepEqual([...new Set(w.sent({ to: 'pine' }).map((row) => row.path))], ['/api/relay/identity']);
});

// ─── The standing rules of a project on a paired relay ──────────────────────

const settled = () => new Promise((resolve) => setImmediate(resolve));
const quinceRules = (w, rules) => {
  const service = w.tin.parts.service();
  service.updateProject(owner, 'quince', { rules }, { version: service.readProject('quince').project.version });
};
const readsOfQuince = (w) => w.sent({ from: 'oak', to: 'tin', path: PEER_PATHS.read_project }).length;

test('rules changed on the home reach a new session set to the project here: the settle reads them', async () => {
  const w = world();
  ownQuince(w);
  quinceRules(w, 'Water at dawn.');
  await w.oak.run('read_project', { project: 'quince' });
  assert.equal(w.oak.parts.rules().copyOf(IDS.tin, w.quince.id).rules, 'Water at dawn.');
  quinceRules(w, 'Water at dusk.');
  w.oak.unlock('c-b', 'tin');
  await w.oak.run('create_session', { relay: 'this', text: 'start the beds', project: 'quince', slice: 's1', project_relay: 'tin-test' });
  addConversation(w.oak.db, 'c-new');
  w.oak.setRef('c-new', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
  const block = w.oak.parts.sessionHint('c-new', 'q-new-1');
  assert.match(block, /<owner_rules>\n> Water at dusk\.\n<\/owner_rules>/);
  assert.doesNotMatch(block, /dawn/);
});

test('a copy older than 60 s: the first prompt gets it as it is, and it is read again in the background', async () => {
  const w = world();
  ownQuince(w);
  quinceRules(w, 'Old rule.');
  await w.oak.run('read_project', { project: 'quince' });
  quinceRules(w, 'New rule.');
  const rules = w.oak.parts.rules();
  rules.copyOf(IDS.tin, w.quince.id).at -= 61_000;
  const reads = readsOfQuince(w);
  addConversation(w.oak.db, 'c-new');
  w.oak.setRef('c-new', { homeRelayId: IDS.tin, projectId: w.quince.id });
  assert.match(rules.rulesFor('c-new', 'q-1'), /\n> Old rule\.\n/);
  for (let i = 0; i < 5; i += 1) await settled();
  assert.equal(readsOfQuince(w), reads + 1);
  assert.equal(rules.copyOf(IDS.tin, w.quince.id).rules, 'New rule.');
  // A copy within its age is not read again.
  addConversation(w.oak.db, 'c-fresh');
  w.oak.setRef('c-fresh', { homeRelayId: IDS.tin, projectId: w.quince.id });
  assert.match(rules.rulesFor('c-fresh', 'q-2'), /\n> New rule\.\n/);
  for (let i = 0; i < 5; i += 1) await settled();
  assert.equal(readsOfQuince(w), reads + 1);
});

test('after a restart there is no copy: the line that the rules could not be read comes once, the next prompt carries them', async () => {
  const w = world();
  ownQuince(w);
  quinceRules(w, 'Mulch the beds.');
  const rules = w.oak.parts.rules();
  assert.equal(rules.copyOf(IDS.tin, w.quince.id), null);
  assert.equal(rules.rulesFor('c-b', 'q-1'), RULES_UNREAD_BLOCK);
  for (let i = 0; i < 5; i += 1) await settled();
  assert.equal(readsOfQuince(w), 1);
  assert.match(rules.rulesFor('c-b', 'q-2'), /\n> Mulch the beds\.\n/);
  assert.equal(rules.rulesFor('c-b', 'q-3'), '');
  // The home offline: the line once, then nothing until the copy is there.
  addConversation(w.oak.db, 'c-late');
  w.oak.setRef('c-late', { homeRelayId: IDS.tin, projectId: w.plum.id });
  w.offline.add('tin');
  assert.equal(rules.rulesFor('c-late', 'q-1'), RULES_UNREAD_BLOCK);
  for (let i = 0; i < 5; i += 1) await settled();
  assert.equal(rules.rulesFor('c-late', 'q-2'), '');
});

test('a definite refusal from the home stops the reads until a read_project fills the copy again', async () => {
  const w = world();
  ownQuince(w);
  quinceRules(w, 'Prune in winter.');
  w.tin.inbound = false;
  const rules = w.oak.parts.rules();
  assert.equal(rules.rulesFor('c-b', 'q-1'), RULES_UNREAD_BLOCK);
  for (let i = 0; i < 5; i += 1) await settled();
  assert.deepEqual(rules.copyOf(IDS.tin, w.quince.id), { refused: true });
  const reads = readsOfQuince(w);
  assert.equal(rules.rulesFor('c-b', 'q-2'), '');
  addConversation(w.oak.db, 'c-new');
  w.oak.setRef('c-new', { homeRelayId: IDS.tin, projectId: w.quince.id });
  assert.equal(rules.rulesFor('c-new', 'q-1'), RULES_UNREAD_BLOCK, 'a new session gets the line, and no read is made');
  for (let i = 0; i < 5; i += 1) await settled();
  assert.equal(readsOfQuince(w), reads, 'no more reads');
  w.tin.inbound = true;
  await w.oak.run('read_project', { project: 'quince' });
  assert.match(rules.rulesFor('c-new', 'q-2'), /\n> Prune in winter\.\n/);
});

test('propose_rule from a paired relay waits in the home\'s Inbox; the home\'s person adds it', async () => {
  const w = world();
  ownQuince(w);
  const answer = await w.oak.run('propose_rule', { project: 'quince', text: 'Label every row.' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.relay, 'tin-test');
  assert.equal(answer.body.status, 'pending');
  assert.match(answer.body.proposalId, /^rpr_/);
  const card = w.tin.parts.ruleCard();
  const [item] = card.items();
  assert.equal(item.text, 'Label every row.');
  assert.deepEqual(item.proposedBy, { relayId: IDS.oak, relayName: 'oak-test', conversationId: 'c-b' });
  assert.equal(item.session.id, '', 'the session is not on the home');
  assert.deepEqual(w.oak.parts.ruleCard().items(), [], 'not in the calling relay\'s Inbox');
  assert.equal(card.answer({ projectId: w.quince.id, proposalId: item.id, decision: 'add' }).status, 200);
  assert.equal(w.tin.project('quince').rules_md, 'Label every row.');
  // A read-only pairing refuses it before anything is sent.
  w.oak.entry('tin').permission = 'read';
  const sent = w.log.length;
  const refused = await w.oak.run('propose_rule', { project: 'quince', text: 'Another.' });
  assert.equal(refused.body.code, CODES.forbidden);
  assert.equal(w.log.length, sent);
});

test('propose_rule for another project of a paired relay, without a mention: locked, the rule never sent', async () => {
  const w = world();
  ownQuince(w);
  const sent = w.log.length;
  const byId = await w.oak.run('propose_rule', { relay: 'tin-test', project: w.plum.id, text: 'Stake every row.' });
  assert.equal(byId.status, 403);
  assert.equal(byId.body.code, CODES.locked);
  assert.equal(w.log.length, sent, 'nothing was sent');
  // A key is looked up in the session's own project there, which is all that goes out.
  const byKey = await w.oak.run('propose_rule', { relay: 'tin-test', project: 'plum', text: 'Stake every row.' });
  assert.equal(byKey.status, 403);
  assert.equal(byKey.body.code, CODES.locked);
  const out = w.log.slice(sent);
  assert.ok(out.every((call) => ['/api/relay/identity', '/api/remote-projects/read'].includes(call.path) && !JSON.stringify(call.body ?? '').includes('Stake every row.')
    && !JSON.stringify(call.body ?? '').includes(w.plum.id)), JSON.stringify(out));
  assert.deepEqual(w.tin.parts.ruleCard().items(), []);
});

// ─── repository proposals on the home ────────────────────────────────────────

const PROPOSED = { repo: 'https://example.com/quince.git', branch: 'main' };

test('a paired relay\'s agent proposes the repository: stored on the home, not active, no right asked', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', ...PROPOSED });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.done.map((step) => step.step), ['propose_repo']);
  assert.equal(answer.body.repoProposal.status, 'pending');
  assert.deepEqual(w.oak.rightCards, []);
  assert.deepEqual(w.sent({ to: 'tin', path: PEER_PATHS.update_project })[0].body.projectRightsAllowed, []);
  assert.equal(w.tin.project('quince').repo_json, null);
  const shown = w.tin.parts.service().readProject('quince', { historyLimit: 0 }).project.repoProposal;
  assert.equal(shown.url, PROPOSED.repo);
  assert.equal(shown.proposedBy.relayId, IDS.oak);
});

test('a bad url is refused on the caller before any change is sent, a create with it too', async () => {
  const w = world({ levels: { oak: { projects: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  const before = w.log.length;
  for (const args of [
    { relay: 'tin-test', project: 'quince', repo: 'example-org/quince', branch: 'main' },
    { relay: 'tin-test', project: 'walnut', create: true, name: 'Walnut', repo: 'not a url', branch: 'main' },
  ]) {
    const answer = await w.oak.run('update_project', args);
    assert.equal(answer.status, 400, JSON.stringify(answer.body));
    assert.equal(answer.body.code, E.invalid);
  }
  const out = w.log.slice(before);
  assert.ok(out.every((call) => ['/api/relay/identity', '/api/remote-projects/read'].includes(call.path)), JSON.stringify(out.map((call) => call.path)));
  assert.equal(w.tin.db.prepare(`SELECT COUNT(*) AS n FROM projects WHERE key = 'walnut'`).get().n, 0);
});

// An older home's contract knows no repo or branch on update_project: it lists
// them as ignored and runs the rest. The caller tells by the missing
// propose_repo step in `done`, asked only when it sent a proposal.
function olderRepoHome(w) {
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_project && record.body?.args) {
      delete record.body.args.repo;
      delete record.body.args.branch;
    }
  });
}

test('an older home drops the repository proposal: the caller answers that it was not applied, with nothing done', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  olderRepoHome(w);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', ...PROPOSED });
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.unsupported);
  assert.match(answer.body.error, /^the home relay is older: the repository proposal was not applied/);
  assert.match(answer.body.note, /project's settings/);
  assert.deepEqual(answer.body.details.done, []);
});

test('an older home drops the proposal next to another change: the other change is done and listed', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  olderRepoHome(w);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { add: [{ key: 'm3', title: 'Harvest' }] }, ...PROPOSED });
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.match(answer.body.error, /^the home relay is older: the repository proposal was not applied/);
  assert.deepEqual(answer.body.details.done.map((step) => step.step), ['add_milestone']);
  assert.match(answer.body.error, /The other changes in details\.done were made there/);
  assert.ok(w.tin.parts.service().readProject(w.quince.id).milestones.some((m) => m.key === 'm3'));
  assert.equal(w.tin.project('quince').repo_json, null);
});

test('an older home drops the proposal of a new project: the answer says the project was created, without the proposal', async () => {
  const w = world({ levels: { oak: { projects: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  olderRepoHome(w);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'walnut', create: true, name: 'Walnut', ...PROPOSED });
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.unsupported);
  assert.match(answer.body.error, /^the home relay is older: the repository proposal was not applied on "tin-test"; the project was created there without it/);
  assert.deepEqual(answer.body.details.done.map((step) => step.step), ['create']);
  assert.equal(w.tin.project('walnut').repo_json, null);
  // Retrying the create would fail on the key: the answer says not to.
  assert.match(answer.body.note, /do not create it again/);
});

test('without a proposal an older home is not suspected: a plain change is done as before', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  olderRepoHome(w);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', milestones: { add: [{ key: 'm3', title: 'Harvest' }] } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
});

test('nothing on the peer route decides a proposal: a decision field is ignored, the line stays the owner\'s', async () => {
  const w = world();
  w.oak.unlock('c-b', 'tin');
  await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', ...PROPOSED });
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'quince', decision: 'confirm', confirm: true, ...PROPOSED });
  assert.equal(answer.body.repoProposal?.status, 'unchanged');
  assert.ok(answer.body.ignored.includes('decision'));
  assert.equal(w.tin.project('quince').repo_json, null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_MOVE_OFFERS_TABLE } from '../migrations/0049-project-move-offers.mjs';
import { PROJECT_ERRORS as E } from '../services/project-service.mjs';
import { PROJECTS_WITH_OFFERS, PROJECT_MOVE_ERRORS as MOVE, PROJECT_MOVE_LIMITS, PROJECT_MOVE_PATHS } from '../services/project-move.mjs';
import { MOVE_AWAITING_TEXT, MOVE_TARGETS_CONCURRENCY, MOVE_TARGETS_TIMEOUT_MS, MOVE_TARGET_REASONS, MOVE_UNPAIRED_TEXT, MOVE_UNRESOLVED_TEXT } from '../services/project-settings.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { tagPrincipal } from '../services/relay-principal.mjs';
import { agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { RemoteRelayError, remoteRelayHttpError } from '../services/remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from '../services/remote-relay-dispatcher.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// The person's settings of a project, and its move to another home relay:
// PATCH /api/projects/:projectId, its move targets, the move and "Resolve
// now". tin keeps "quince"; elm is a paired relay it can move to. A call
// between them goes through the real dispatcher on elm.

const IDS = { tin: 'relay-tin-id', elm: 'relay-elm-id' };
const AT = '2026-12-01T08:00:00.000Z';
const owner = { kind: 'person' };
const IMPORT = PROJECT_MOVE_PATHS.import_project;
const STATUS = PROJECT_MOVE_PATHS.move_status;
const PATH = '/api/projects/:projectId';
const TARGETS = '/api/projects/:projectId/move-targets';
const MOVE_PATH = '/api/projects/:projectId/move';
const RESOLVE = '/api/projects/:projectId/move/resolve';
const MARKER = 'MARKER-settings-7d1e';

// A paired relay's key for this relay, in the shape the registry keeps it (an invented value).
const KEYED = Object.freeze({ peerToken: `oarp1_${'k'.repeat(32)}`, peerTokenState: 'active', protocol: 2 });

const timedOut = () => new RemoteRelayError(CODES.offline, 'the relay did not answer in time', { detail: 'TimeoutError' });

function routesOf(relay, { registry = relay.registry, client = relay.client } = {}) {
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  registerProjectRoutes(app, {
    auth: (_req, _res, next) => next(),
    db: relay.db,
    parts: relay.parts,
    conversationGroups: null,
    remoteRelayRegistry: registry,
    remoteRelayClient: client,
    remoteRelayInbound: { listRelays: () => relay.entries, selfNames: () => [`${relay.name}-test`], inboundEnabled: () => true },
    logger: relay.logger,
  });
  return async function call(method, path, { body = {}, params = {}, query = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers: {}, params, query }, principal), res);
    return captured;
  };
}

// Each relay's identity is this OAR's. world() stands for relays that
// import a moved project at once, without the offers table, as an OAR before
// 0049 does (the parts take importsAtOnceForTests); world({ offers:
// true }) for ones whose person accepts it on a card first.
function makeRelay(w, name, { offers = false } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  if (!offers) db.exec(`DROP TABLE ${PROJECT_MOVE_OFFERS_TABLE}`);
  const relay = { name, db, logs: [] };
  relay.logger = { log: (line) => relay.logs.push(String(line)), warn: (line) => relay.logs.push(String(line)) };
  relay.parts = createProjectParts({ db, selfRelayId: () => IDS[name], now: () => w.clock.now, logger: relay.logger, ...(offers ? {} : { importsAtOnceForTests: true }) });
  relay.entries = Object.keys(IDS).filter((other) => other !== name).map((other) => ({
    id: `r-${other}`, relayId: IDS[other], name: `${other}-test`, url: `https://${other}.example.test`, permission: 'full', epoch: 0,
  }));
  relay.identity = { relayId: IDS[name], name: `${name}-test`, version: '0.9.40', remoteRelays: { protocol: 1, inbound: true, projects: PROJECTS_WITH_OFFERS } };
  relay.registry = {
    list: () => relay.entries,
    get: (id) => relay.entries.find((entry) => entry.id === id) || null,
    resolve: (query) => {
      const found = relay.entries.find((entry) => entry.name === String(query || '').replace(/^@/, ''));
      return found ? { relay: found } : { error: 'unknown', names: relay.entries.map((entry) => entry.name) };
    },
    selfIdentity: () => relay.identity,
    selfName: () => `${name}-test`,
    instanceId: () => IDS[name],
    agentRights: null,
  };
  relay.client = { request: (entry, method, route, opts = {}) => w.route(name, entry, method, route, opts) };
  // The dispatcher builds the project tool, which hands the parts its move.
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
    logger: relay.logger,
    emitStatusEvent: () => {},
    projects: relay.parts,
  });
  relay.parts.outbox().stop();
  relay.service = () => relay.parts.service();
  relay.count = (table, projectId) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'projects' ? 'id' : 'project_id'} = ?`).get(projectId).n;
  return relay;
}

function world({ offers = false } = {}) {
  const w = { clock: { now: Date.parse('2026-12-01T10:00:00.000Z') }, log: [], before: [] };
  w.route = async (from, entry, method, route, opts) => {
    const to = Object.keys(IDS).find((name) => IDS[name] === entry?.relayId);
    const record = { from, to, method, path: route };
    w.log.push(record);
    for (const hook of w.before) await hook(record);
    if (!to) throw new RemoteRelayError(CODES.offline, 'not reachable (ECONNREFUSED)', { detail: 'ECONNREFUSED' });
    const target = w[to];
    if (method === 'GET' && route === '/api/relay/identity') return target.registry.selfIdentity();
    const action = Object.keys(PROJECT_MOVE_PATHS).find((key) => PROJECT_MOVE_PATHS[key] === route);
    if (method !== 'POST' || !action) throw new RemoteRelayError(CODES.notFound, 'answered HTTP 404', { status: 404 });
    const reply = await target.dispatcher.projectPeer({
      action,
      req: tagPrincipal({ headers: {}, body: structuredClone(opts.body ?? {}) }, peerPrincipal(target.entries.find((row) => row.relayId === IDS[from]))),
      inbound: { inboundEnabled: () => true },
    });
    if (reply.status !== 200) throw remoteRelayHttpError(entry, reply.status, reply.body);
    return reply.body;
  };
  // A fault on one path, `times` times, before the other relay sees it.
  w.fault = (path, error, times = 1) => {
    let left = times;
    w.before.push((record) => {
      if (record.path !== path || left <= 0) return;
      left -= 1;
      throw error;
    });
  };
  w.clear = () => { w.before.length = 0; };
  w.sent = (path) => w.log.filter((row) => row.path === path);
  for (const name of Object.keys(IDS)) w[name] = makeRelay(w, name, { offers });
  const tin = w.tin.service();
  tin.createProject(owner, { key: 'quince', name: 'Quince Orchard', repo: { url: 'https://example.test/quince.git', branch: 'main' } });
  tin.addMilestone(owner, 'quince', { key: 'm1', title: 'Planting' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's1', title: 'Holes' });
  tin.updateProject(owner, 'quince', { state: 'active' });
  tin.createProject(owner, { key: 'pear', name: 'Pear' });
  w.quince = tin.readProject('quince').project;
  w.call = routesOf(w.tin);
  w.version = () => w.tin.service().readProject('quince', { historyLimit: 0 }).project.version;
  w.project = () => w.tin.service().readProject('quince', { historyLimit: 0 }).project;
  w.patch = (body) => w.call('PATCH', PATH, { params: { projectId: 'quince' }, body });
  return w;
}

function addPendingVerification(w, id = 'vrf_pending1') {
  const slice = w.tin.db.prepare('SELECT * FROM project_slices WHERE project_id = ? AND key = ?').get(w.quince.id, 's1');
  w.tin.db.prepare(`INSERT INTO project_verifications (id, project_id, slice_id, slice_version, evidence_json, requested_by_json, state, created_at)
    VALUES (?, ?, ?, ?, '{"commit":"${'a'.repeat(40)}"}', '{"kind":"agent","relayId":"${IDS.tin}"}', 'pending', ?)`).run(id, w.quince.id, slice.id, slice.version, AT);
}

// ─── The settings ───────────────────────────────────────────────────────────

test('settings and the move are the person\'s: an agent token and a paired relay get 403, nothing changes, no relay is asked', async () => {
  const w = world();
  const version = w.version();
  for (const principal of [agentPrincipal('c-a'), peerPrincipal(w.tin.entries[0])]) {
    for (const [method, path, body] of [['PATCH', PATH, { version, name: 'Taken' }], ['GET', TARGETS, {}], ['POST', MOVE_PATH, { toRelayId: IDS.elm }], ['POST', RESOLVE, {}]]) {
      const refused = await w.call(method, path, { params: { projectId: 'quince' }, body, principal });
      assert.equal(refused.status, 403, `${method} ${path}`);
      assert.equal(refused.body.code, CODES.forbidden);
    }
  }
  assert.equal(w.version(), version);
  assert.equal(w.project().name, 'Quince Orchard');
  assert.deepEqual(w.log, []);
});

test('each setting saves on the version it was made on; the answer carries the new version; one log line, ids and codes only', async () => {
  const w = world();
  let version = w.version();
  const saved = await w.patch({ version, name: 'Quince Grove', goal: `Fruit by June ${MARKER}`, staleDays: 21 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.ok, saved.body.projectId, saved.body.version], [true, w.quince.id, version + 1]);
  assert.deepEqual([w.project().name, w.project().goal, w.project().staleDays], ['Quince Grove', `Fruit by June ${MARKER}`, 21]);
  version = saved.body.version;
  const paused = await w.patch({ version, state: 'paused', pausedUntil: '2026-12-20', pauseNote: 'After the frost' });
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assert.deepEqual([w.project().state, w.project().pausedUntil, w.project().pauseNote], ['paused', '2026-12-20T00:00:00.000Z', 'After the frost']);
  const active = await w.patch({ version: paused.body.version, state: 'active' });
  assert.deepEqual([w.project().state, w.project().pausedUntil, w.project().pauseNote], ['active', null, '']);
  const rekeyed = await w.patch({ version: active.body.version, key: 'quince-grove' });
  assert.equal(rekeyed.status, 200, JSON.stringify(rekeyed.body));
  assert.equal(w.tin.service().readProject(w.quince.id, { historyLimit: 0 }).project.key, 'quince-grove');
  // Nothing changed: the same version, said so.
  const same = await w.call('PATCH', PATH, { params: { projectId: w.quince.id }, body: { version: rekeyed.body.version, name: 'Quince Grove' } });
  assert.deepEqual([same.status, same.body.unchanged, same.body.version], [200, true, rekeyed.body.version]);
  const lines = w.tin.logs.filter((line) => line.startsWith('[projects] settings'));
  assert.equal(lines.length, 5);
  assert.ok(lines.every((line) => line === `[projects] settings project=${w.quince.id.slice(0, 8)} → ok`), lines.join('\n'));
  assert.ok(!w.tin.logs.join('\n').includes(MARKER), 'no text of the project in the log');
});

test('the standing rules: the person saves them up to 4,000 characters through the settings; an agent token or a paired relay cannot', async () => {
  const w = world();
  const version = w.version();
  for (const principal of [agentPrincipal('c-a'), peerPrincipal(w.tin.entries[0])]) {
    const refused = await w.call('PATCH', PATH, { params: { projectId: 'quince' }, body: { version, rules: 'Agents set nothing here.' }, principal });
    assert.deepEqual([refused.status, refused.body.code], [403, CODES.forbidden]);
  }
  assert.equal(w.tin.service().readProject(w.quince.id, { historyLimit: 0 }).project.rules, '');
  const full = 'r'.repeat(3999) + '.';
  const saved = await w.patch({ version, rules: full });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.version, version + 1);
  assert.equal(w.tin.service().readProject(w.quince.id, { historyLimit: 0 }).project.rules, full);
  const cleared = await w.patch({ version: saved.body.version, rules: '' });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(w.tin.service().readProject(w.quince.id, { historyLimit: 0 }).project.rules, '');
});

test('a stale version, a key taken, a bad branch, a missing version, rules that are not text and unknown fields are refused and change nothing', async () => {
  const w = world();
  const version = w.version();
  const cases = [
    [{ version: version - 1, name: 'Old' }, 409, E.conflict],
    [{ version, key: 'pear' }, 409, E.keyTaken],
    [{ version, repo: { url: 'https://example.test/quince.git', branch: 'bad..branch' } }, 400, E.invalid],
    [{ name: 'No version' }, 400, E.invalid],
    [{ version: '3', name: 'Text version' }, 400, E.invalid],
    [{ version, rules: ['not text'] }, 400, E.invalid],
    [{ version, rules: 'x'.repeat(4001) }, 400, E.tooLong],
    [{ version, moving: true }, 400, E.invalid],
    [{ version, archived: 'yes' }, 400, E.invalid],
    [{ version, staleDays: 0 }, 400, E.invalid],
    [{ version, pausedUntil: '2026-12-20' }, 400, E.invalid],
    [[{ version }], 400, E.invalid],
  ];
  for (const [body, status, code] of cases) {
    const answer = await w.patch(body);
    assert.equal(answer.status, status, JSON.stringify([body, answer.body]));
    assert.equal(answer.body.code, code, JSON.stringify(body));
  }
  assert.equal(w.version(), version);
  assert.equal(w.project().key, 'quince');
  const rules = await w.patch({ version, rules: 7 });
  assert.equal(rules.body.details.field, 'rules');
  assert.ok(w.tin.logs.includes(`[projects] settings project=quince → ${E.conflict}`), w.tin.logs.join('\n'));
});

test('the repository: a user name and password in the URL are not kept; a new target withdraws the pending Verify cards and says how many', async () => {
  const w = world();
  addPendingVerification(w);
  const page = await w.call('GET', PATH, { params: { projectId: 'quince' } });
  assert.equal(page.body.pendingVerifications, page.body.verifications.length);
  assert.equal(page.body.pendingVerifications, 1);
  // The same target (only the user info differs): nothing is withdrawn.
  const same = await w.patch({ version: w.version(), repo: { url: 'https://dev:hunter2@example.test/quince.git', branch: 'main' } });
  assert.equal(same.status, 200, JSON.stringify(same.body));
  assert.equal(same.body.verificationsWithdrawn, undefined);
  assert.equal(JSON.stringify(w.project().repo).includes('hunter2'), false);
  assert.deepEqual(w.project().repo, { url: 'https://example.test/quince.git', branch: 'main' });
  const moved = await w.patch({ version: w.version(), repo: { url: 'https://example.test/quince.git', branch: 'release' } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.verificationsWithdrawn, 1);
  assert.equal((await w.call('GET', PATH, { params: { projectId: 'quince' } })).body.pendingVerifications, 0);
});

test('archive and unarchive: an archived project takes no other setting until it is unarchived', async () => {
  const w = world();
  const archived = await w.patch({ version: w.version(), archived: true });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(w.project().archived, true);
  const refused = await w.patch({ version: w.version(), name: 'While archived' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, E.archived);
  const back = await w.patch({ version: w.version(), archived: false });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(w.project().archived, false);
  assert.equal((await w.patch({ version: w.version(), name: 'Awake' })).status, 200);
});

test('a refusal logs only the id characters of the param as sent, at most 8: no line break, no other text', async () => {
  const w = world();
  const sent = ['plum-tree-orchard', 'qu\nince', 'quince\r\n[projects] settings project=forged → ok', `nowhere ${MARKER}`, 'pe\u2028ar', 'pe\u0085ar', 'pe\u2029ar'];
  for (const projectId of sent) {
    for (const [method, path, body] of [['PATCH', PATH, { version: 1, name: 'x' }], ['POST', MOVE_PATH, { toRelayId: IDS.elm }], ['POST', RESOLVE, {}]]) {
      await w.call(method, path, { params: { projectId }, body });
    }
  }
  const lines = w.tin.logs.filter((line) => line.startsWith('[projects]'));
  assert.equal(lines.length, sent.length * 3, lines.join('\n'));
  assert.ok(lines.every((line) => /^\[projects\] (settings|move|move resolve) project=[A-Za-z0-9_-]{0,8} → [A-Z_]+$/.test(line)), lines.join('\n'));
  assert.deepEqual([...new Set(lines.map((line) => line.split(' → ')[0].split('project=')[1]))], ['plum-tre', 'quince', 'quincepr', 'nowhereM', 'pear']);
  assert.ok(!w.tin.logs.some((line) => /[\r\n\u0085\u2028\u2029]|forged|MARKER/.test(line)), w.tin.logs.join('\n'));
  assert.equal(w.project().name, 'Quince Orchard');
});

test('an unknown project answers 404 on every route, and no relay is asked', async () => {
  const w = world();
  for (const [method, path, body] of [['PATCH', PATH, { version: 1, name: 'x' }], ['GET', TARGETS, {}], ['POST', MOVE_PATH, { toRelayId: IDS.elm }], ['POST', RESOLVE, {}]]) {
    const answer = await w.call(method, path, { params: { projectId: 'nowhere' }, body });
    assert.equal(answer.status, 404, `${method} ${path}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, E.notFound);
  }
  assert.deepEqual(w.log, []);
});

// ─── Where it can move ──────────────────────────────────────────────────────

test('move targets: each paired relay asked for its identity now, at most 4 at a time with 5 s each; why one is not offered', async () => {
  const w = world();
  const entry = (id, more = {}) => ({ id: `r-${id}`, relayId: `relay-${id}-id`, name: `${id}-test`, url: `https://${id}.example.test`, ...KEYED, ...more });
  const entries = [
    entry('elm'),
    entry('fig'),
    entry('ash'),
    entry('yew', { identityHold: true }),
    entry('box', { peerTokenState: 'revoked' }),
    entry('bay', { peerTokenState: 'unlisted' }),
    entry('oak', { peerToken: undefined, peerTokenState: 'required' }),
    entry('pine', { protocol: 1 }),
    entry('elder'),
    entry('lime'),
    entry('tin-self', { relayId: IDS.tin }),
    { id: 'r-old', name: 'no-id', url: 'https://old.example.test' },
  ];
  let open = 0;
  let most = 0;
  const asked = [];
  const client = {
    async request(relay, method, path, opts) {
      asked.push({ id: relay.id, method, path, hops: opts.hops, timeoutMs: opts.timeoutMs });
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setImmediate(resolve));
      open -= 1;
      if (relay.id === 'r-fig') return { relayId: relay.relayId, remoteRelays: { protocol: 1 } };
      if (relay.id === 'r-ash') throw new RemoteRelayError(CODES.notFound, 'answered HTTP 404', { status: 404 });
      if (relay.id === 'r-elder') throw timedOut();
      if (relay.id === 'r-lime') throw new RemoteRelayError(CODES.unauthorized, 'answered HTTP 401', { status: 401 });
      return { relayId: relay.relayId, remoteRelays: { protocol: 1, projects: PROJECTS_WITH_OFFERS } };
    },
  };
  const call = routesOf(w.tin, { registry: { ...w.tin.registry, list: () => entries }, client });
  // The page does not ask: only the picker does.
  await call('GET', PATH, { params: { projectId: 'quince' } });
  assert.deepEqual(asked, []);
  const answer = await call('GET', TARGETS, { params: { projectId: 'quince' } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.targets.map((row) => [row.relayId, row.name, row.offered, row.reason || null]), [
    ['relay-elm-id', 'elm-test', true, null],
    ['relay-fig-id', 'fig-test', false, MOVE_TARGET_REASONS.tooOld],
    ['relay-ash-id', 'ash-test', false, MOVE_TARGET_REASONS.tooOld],
    ['relay-yew-id', 'yew-test', false, MOVE_TARGET_REASONS.held],
    ['relay-box-id', 'box-test', false, MOVE_TARGET_REASONS.noKey],
    ['relay-bay-id', 'bay-test', false, MOVE_TARGET_REASONS.oneWay],
    ['relay-oak-id', 'oak-test', false, MOVE_TARGET_REASONS.noKeyYet],
    ['relay-pine-id', 'pine-test', false, MOVE_TARGET_REASONS.tooOld],
    ['relay-elder-id', 'elder-test', false, MOVE_TARGET_REASONS.noAnswer],
    ['relay-lime-id', 'lime-test', false, MOVE_TARGET_REASONS.noKey],
  ]);
  assert.equal(answer.body.targets[0].url, 'https://elm.example.test');
  assert.deepEqual(asked.map((row) => row.id).sort(), ['r-ash', 'r-elder', 'r-elm', 'r-fig', 'r-lime']);
  assert.ok(asked.every((row) => row.method === 'GET' && row.path === '/api/relay/identity' && row.hops === 1 && row.timeoutMs === MOVE_TARGETS_TIMEOUT_MS));
  assert.ok(most <= MOVE_TARGETS_CONCURRENCY && most > 1, `at most ${MOVE_TARGETS_CONCURRENCY} at a time (${most})`);
});

// ─── The move ───────────────────────────────────────────────────────────────

test('the move: elm holds the project, the answer names elm for "Open there", the page on tin answers PROJECT_MOVED', async () => {
  const w = world();
  const moved = await w.call('POST', MOVE_PATH, { params: { projectId: 'quince' }, body: { toRelayId: IDS.elm } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.state, moved.body.homeRelayId, moved.body.relay], ['moved', IDS.elm, { name: 'elm-test', url: 'https://elm.example.test' }]);
  assert.equal(w.elm.service().readProject('quince', { historyLimit: 0 }).project.id, w.quince.id);
  const page = await w.call('GET', PATH, { params: { projectId: 'quince' } });
  assert.deepEqual([page.status, page.body.code, page.body.details.homeRelayId], [409, E.moved, IDS.elm]);
  assert.deepEqual(w.tin.logs.filter((line) => line.startsWith('[projects] move')), [`[projects] move project=${w.quince.id.slice(0, 8)} → moved`]);
  // A relay that is not paired, or this relay itself: refused, nothing marked.
  const fresh = world();
  for (const toRelayId of ['relay-nowhere-id', IDS.tin, '']) {
    const refused = await fresh.call('POST', MOVE_PATH, { params: { projectId: 'quince' }, body: { toRelayId } });
    assert.deepEqual([refused.status, refused.body.code, refused.body.details.reason], [409, MOVE.refused, 'not_paired']);
  }
  assert.equal(fresh.project().moving, false);
  assert.equal(fresh.sent(IMPORT).length, 0);
});

test('a move elm does not answer: the page shows where to and since when, why once it is stuck; Resolve now keeps it moving, then cancels it once elm answers it never took it', async () => {
  const w = world();
  w.fault(IMPORT, timedOut());
  w.fault(STATUS, timedOut(), 3);
  const started = await w.call('POST', MOVE_PATH, { params: { projectId: 'quince' }, body: { toRelayId: IDS.elm } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual([started.body.state, started.body.unresolved, started.body.relay], ['moving', true, undefined]);
  const page = await w.call('GET', PATH, { params: { projectId: 'quince' } });
  assert.deepEqual([page.body.readOnly, page.body.readOnlyReason], [true, 'moving']);
  assert.deepEqual(page.body.home, { self: true, relayId: IDS.tin });
  const since = page.body.move.since;
  assert.ok(since);
  assert.deepEqual(page.body.move, { toRelayId: IDS.elm, toRelayName: 'elm-test', since, stuck: null, awaiting: null });
  // An hour on: stuck, and why (the sweep's last ask timed out).
  w.clock.now = Date.parse(since) + PROJECT_MOVE_LIMITS.stuckMs;
  const unresolved = await w.call('POST', RESOLVE, { params: { projectId: 'quince' } });
  assert.deepEqual([unresolved.status, unresolved.body.code, unresolved.body.error], [409, MOVE.unresolved, MOVE_UNRESOLVED_TEXT]);
  const stuck = await w.call('GET', PATH, { params: { projectId: 'quince' } });
  assert.deepEqual(stuck.body.move.stuck, { since, case: 'no_answer' });
  assert.equal(w.project().moving, true);
  // elm answers: it never got the import, so it fences the move; it stays here.
  w.clear();
  const cancelled = await w.call('POST', RESOLVE, { params: { projectId: 'quince' } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.deepEqual(cancelled.body, { ok: true, state: 'cancelled', projectId: w.quince.id, toRelayId: IDS.elm, code: MOVE.unresolved });
  assert.equal(w.project().moving, false);
  assert.equal(w.elm.count('projects', w.quince.id), 0);
  assert.equal((await w.call('GET', PATH, { params: { projectId: 'quince' } })).body.move, null);
  // Nothing open any more.
  const none = await w.call('POST', RESOLVE, { params: { projectId: 'quince' } });
  assert.deepEqual([none.status, none.body.code, none.body.details.reason], [409, MOVE.refused, 'not_moving']);
  const lines = w.tin.logs.filter((line) => line.startsWith('[projects] move resolve'));
  const id8 = w.quince.id.slice(0, 8);
  assert.deepEqual(lines, [
    `[projects] move resolve project=${id8} → ${MOVE.unresolved}`,
    `[projects] move resolve project=${id8} → cancelled`,
    `[projects] move resolve project=${id8} → ${MOVE.refused}`,
  ]);
});

test('Resolve now on a move elm took: it finishes, and the answer names elm', async () => {
  const w = world();
  // elm imports, but its answer is lost; move-status does not answer once.
  let lost = true;
  const route = w.route;
  w.route = async (from, entry, method, path, opts) => {
    const reply = await route(from, entry, method, path, opts);
    if (path === IMPORT && lost) { lost = false; throw timedOut(); }
    return reply;
  };
  w.fault(STATUS, timedOut());
  const started = await w.call('POST', MOVE_PATH, { params: { projectId: 'quince' }, body: { toRelayId: IDS.elm } });
  assert.equal(started.body.state, 'moving', JSON.stringify(started.body));
  const done = await w.call('POST', RESOLVE, { params: { projectId: 'quince' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.state, done.body.homeRelayId, done.body.relay], ['moved', IDS.elm, { name: 'elm-test', url: 'https://elm.example.test' }]);
  assert.equal(w.elm.service().readProject('quince', { historyLimit: 0 }).project.id, w.quince.id);
});

test('before the project tool is ready the move routes answer 503 and the page shows no move', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => IDS.tin, logger: { log() {}, warn() {} } });
  parts.service().createProject(owner, { key: 'quince', name: 'Quince' });
  const relay = { name: 'tin', db, parts, entries: [], registry: { list: () => [], selfName: () => 'tin-test' }, client: { request: async () => { throw new Error('none'); } }, logger: { log() {}, warn() {} } };
  const call = routesOf(relay);
  for (const path of [MOVE_PATH, RESOLVE]) {
    const answer = await call('POST', path, { params: { projectId: 'quince' }, body: { toRelayId: IDS.elm } });
    assert.deepEqual([answer.status, answer.body.code], [503, 'PROJECT_MOVE_UNAVAILABLE'], path);
  }
  const page = await call('GET', PATH, { params: { projectId: 'quince' } });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.equal(page.body.move, null);
});

test('a move that waits for elm\'s owner: the page says so, Resolve now keeps it, Cancel move withdraws the card; with the pairing gone, a forced cancel is refused and says why until the relays are paired again', async () => {
  const w = world({ offers: true });
  const started = await w.call('POST', MOVE_PATH, { params: { projectId: 'quince' }, body: { toRelayId: IDS.elm } });
  assert.deepEqual([started.status, started.body.state, started.body.awaiting], [200, 'moving', 'owner']);
  const page = await w.call('GET', PATH, { params: { projectId: 'quince' } });
  assert.equal(page.body.move.awaiting, 'owner');
  const asked = await w.call('POST', RESOLVE, { params: { projectId: 'quince' } });
  assert.deepEqual([asked.status, asked.body.code, asked.body.error, asked.body.details.case], [409, MOVE.unresolved, MOVE_AWAITING_TEXT, 'owner']);
  const withdrawn = await w.call('POST', RESOLVE, { params: { projectId: 'quince' }, body: { withdraw: true } });
  assert.deepEqual([withdrawn.status, withdrawn.body.state, withdrawn.body.code], [200, 'cancelled', MOVE.withdrawn]);
  assert.equal(w.project().moving, false);

  const v = world({ offers: true });
  await v.call('POST', MOVE_PATH, { params: { projectId: 'quince' }, body: { toRelayId: IDS.elm } });
  const entries = v.tin.entries;
  v.tin.entries = [];
  for (const body of [{ withdraw: true }, { withdraw: true, force: true }]) {
    const unpaired = await v.call('POST', RESOLVE, { params: { projectId: 'quince' }, body });
    assert.deepEqual([unpaired.status, unpaired.body.code, unpaired.body.error, unpaired.body.details.case, unpaired.body.details.forceable], [409, MOVE.unresolved, MOVE_UNPAIRED_TEXT, 'unpaired', undefined], JSON.stringify(body));
    assert.equal(v.project().moving, true);
  }
  assert.equal(v.tin.logs.filter((line) => line.startsWith('[projects] move resolve')).at(-1), `[projects] move resolve project=${v.quince.id.slice(0, 8)} → ${MOVE.unresolved}`);
  v.tin.entries = entries;
  const ended = await v.call('POST', RESOLVE, { params: { projectId: 'quince' }, body: { withdraw: true } });
  assert.deepEqual([ended.status, ended.body.state, ended.body.code], [200, 'cancelled', MOVE.withdrawn]);
  assert.equal(v.project().moving, false);
});

test('a repository an agent proposed: the page shows it, not in use; a Settings save of that line makes it the repository and ends the proposal', async () => {
  const w = world();
  const agent = { kind: 'agent', relayId: IDS.tin, conversationId: 'c-setup', relayName: 'tin', calledAs: 'c-setup', rights: [], lineage: [{ relayId: IDS.tin, conversationId: 'c-setup' }] };
  const { proposalId } = w.tin.service().proposeRepo(agent, 'quince', { url: 'https://token-user:fake-secret@example.test/fork.git', branch: 'release' });
  const page = await w.call('GET', PATH, { params: { projectId: 'quince' } });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const shown = page.body.repoProposal;
  assert.deepEqual([shown.proposalId, shown.url, shown.branch, shown.proposedByText], [proposalId, 'https://example.test/fork.git', 'release', 'an agent on this relay']);
  assert.equal(JSON.stringify(page.body).includes('fake-secret'), false);
  assert.deepEqual(page.body.project.repo, { url: 'https://example.test/quince.git', branch: 'main' }, 'the confirmed line is unchanged');
  const saved = await w.patch({ version: w.version(), repo: { url: 'https://example.test/fork.git', branch: 'release' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const after = await w.call('GET', PATH, { params: { projectId: 'quince' } });
  assert.equal(after.body.repoProposal, null);
  assert.deepEqual(after.body.project.repo, { url: 'https://example.test/fork.git', branch: 'release' });
});

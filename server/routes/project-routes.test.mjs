import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { PROJECTS_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { applySchema } from '../db-schema.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { PROJECT_ERRORS as E, PROJECT_LIMITS } from '../services/project-service.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { PROJECTS_REMOTE_ROWS_MAX, PROJECTS_REMOTE_TIMEOUT_MS, cleanRemoteProject, registerProjectRoutes } from './project-routes.mjs';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SELF = 'instance-bench';
const owner = { kind: 'person' };
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const OTHER = { id: 'r-shed', relayId: 'instance-shed', name: 'shed-relay', url: 'https://relay-c.example.test', lastStatus: 'online' };

function addConversation(db, id) {
  const at = '2026-12-01T08:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(id, id, at, at);
}

/**
 * This relay: project "walnut" (m1: s1 and s2 planned), "sketch" without
 * slices, an archived "attic", and a group of two sessions. `client`
 * answers a paired relay's call (or throws); `paired` the registry's list.
 */
function boot({ client = null, paired = [PAIRED], emit = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  addConversation(db, 'c-one');
  addConversation(db, 'c-two');
  const groups = createConversationGroupRepository(db);
  const group = groups.createGroup({ name: 'Beds', conversationIds: ['c-one', 'c-two'] });
  const emitted = [];
  const parts = createProjectParts({
    db,
    selfRelayId: () => SELF,
    // Every argument, so an event that grows a payload shows.
    emit: emit || ((...args) => emitted.push(args)),
    logger: { log() {}, warn() {} },
  });
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut', goal: 'A quiet garden' });
  service.addMilestone(owner, 'walnut', { key: 'm1', title: 'Beds' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's1', title: 'Soil' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's2', title: 'Seeds' });
  service.updateProject(owner, 'walnut', { state: 'active' });
  service.createProject(owner, { key: 'sketch', name: 'Sketch' });
  service.createProject(owner, { key: 'attic', name: 'Attic' });
  service.updateProject(owner, 'attic', { archived: true });
  const calls = [];
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) {
    app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  }
  registerProjectRoutes(app, {
    auth: (_req, _res, next) => next(),
    db,
    parts,
    conversationGroups: groups,
    remoteRelayRegistry: { selfName: () => 'bench-relay', list: () => paired },
    remoteRelayClient: {
      async request(relay, method, path, options = {}) {
        calls.push({ relay: relay.id, method, path, body: options.body, timeoutMs: options.timeoutMs });
        if (!client) throw new Error('no paired relay in this test');
        return client(relay, method, path, options);
      },
    },
    remoteRelayInbound: {
      listRelays: () => [PAIRED, OTHER],
      selfNames: () => ['bench-relay'],
      inboundEnabled: () => true,
    },
    logger: { log() {}, warn() {} },
  });
  async function call(method, path, { body = {}, headers = {}, params = {}, query = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    const req = withPrincipal({ body, headers, params, query }, principal);
    await handler(req, res);
    return captured;
  }
  const attached = (projectKey) => {
    const id = service.readProject(projectKey, { historyLimit: 0 }).project.id;
    return db.prepare(`SELECT relay_id, group_id FROM project_groups WHERE project_id = ?`).all(id);
  };
  return { db, groups, group, parts, service, emitted, calls, call, attached };
}

const remoteRow = (extra = {}) => ({
  id: 'prj_lab1',
  key: 'pear',
  name: 'Pear',
  state: 'active',
  pausedUntil: null,
  currentMilestone: { id: 'mil_1', key: 'm1', title: 'Roots' },
  progress: { verified: 1, total: 3, dropped: 0, pendingChecks: 1, label: '1 of 3 verified' },
  updatedAt: '2026-12-01T09:00:00.000Z',
  version: 4,
  ...extra,
});

// ─── GET /api/projects ───────────────────────────────────────────────────────

test('this relay comes first with its projects, progress, pending checks and groups; paired relays after it', async () => {
  const fx = boot({ client: async () => ({ ok: true, relay: 'lab-relay', projects: [remoteRow()], totals: { verified: 1, total: 3 } }) });
  const before = await fx.call('GET', '/api/projects');
  assert.equal(before.status, 200);
  const [self, lab] = before.body.relays;
  assert.deepEqual({ id: self.id, relayId: self.relayId, name: self.name, self: self.self, reachable: self.reachable }, { id: 'self', relayId: SELF, name: 'bench-relay', self: true, reachable: true });
  assert.deepEqual(self.projects.map((row) => row.key).sort(), ['sketch', 'walnut']);
  const walnut = self.projects.find((row) => row.key === 'walnut');
  assert.equal(walnut.progress.label, '0 of 2 verified');
  assert.equal(walnut.progress.pendingChecks, 0);
  assert.deepEqual(walnut.currentMilestone.title, 'Beds');
  assert.deepEqual(walnut.groups, []);
  assert.equal(self.projects.find((row) => row.key === 'sketch').progress.label, 'no slices');
  // The service's rows as they are (pendingChecks included), with the groups and the warnings' count added.
  const listed = fx.service.listProjects().projects;
  assert.deepEqual(self.projects, listed.map((row) => ({ ...row, groups: [], warnings: 0 })));
  assert.deepEqual(self.totals, { verified: 0, total: 2 });
  assert.deepEqual({ id: lab.id, name: lab.name, url: lab.url, reachable: lab.reachable, status: lab.status }, { id: 'r-lab', name: 'lab-relay', url: 'https://relay-b.example.test', reachable: true, status: 'online' });
  assert.equal(typeof lab.lastSeenAt, 'string');
  assert.deepEqual(lab.projects, [remoteRow()]);
  assert.deepEqual(lab.totals, { verified: 1, total: 3 });
  assert.deepEqual(fx.calls, [{ relay: 'r-lab', method: 'POST', path: REMOTE_RELAY_PROJECT_PEER_PATHS.list_projects, body: { args: {} }, timeoutMs: PROJECTS_REMOTE_TIMEOUT_MS }]);
  fx.service.attachGroup(owner, 'walnut', { groupId: fx.group.id });
  const after = await fx.call('GET', '/api/projects', { query: { scope: 'self' } });
  const [attachedGroup] = after.body.relays[0].projects.find((row) => row.key === 'walnut').groups;
  assert.deepEqual({ ...attachedGroup, addedAt: typeof attachedGroup.addedAt }, { relayId: SELF, groupId: fx.group.id, addedAt: 'string' });
});

test('archived projects only with ?archived=1, and for this relay only', async () => {
  const fx = boot({ client: async () => ({ ok: true, projects: [remoteRow()] }) });
  const plain = await fx.call('GET', '/api/projects', { query: { scope: 'self' } });
  assert.ok(!plain.body.relays[0].projects.some((row) => row.key === 'attic'));
  const all = await fx.call('GET', '/api/projects', { query: { archived: '1' } });
  const attic = all.body.relays[0].projects.find((row) => row.key === 'attic');
  assert.equal(attic.archived, true);
  assert.deepEqual(fx.calls.map((entry) => entry.body), [{ args: {} }], 'the paired relay is asked the same way');
});

test('?scope=self asks no paired relay', async () => {
  const fx = boot({ client: async () => { throw new Error('must not be asked'); }, paired: [PAIRED, OTHER] });
  const answer = await fx.call('GET', '/api/projects', { query: { scope: 'self' } });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.relays.length, 1);
  assert.equal(fx.calls.length, 0);
  assert.equal('remoteGroupLinks' in answer.body.relays[0], false, 'no field without a mirror row');
});

test('this relay lists its groups attached to a paired relay\'s projects; a home no longer paired is greyed', async () => {
  const paired = [PAIRED];
  const fx = boot({ client: async () => ({ ok: true, projects: [] }), paired });
  const mirror = fx.parts.groupLinks().mirror();
  mirror.apply(PAIRED.relayId, { projectId: 'prj_lab1', groupId: fx.group.id, attached: true, projectKey: 'pear', projectName: 'Pear', seq: 3 });
  mirror.apply(OTHER.relayId, { projectId: 'prj_shed1', groupId: fx.group.id, attached: false, projectKey: 'fig', projectName: 'Fig', seq: 2 });
  const link = { homeRelayId: PAIRED.relayId, homeName: 'lab-relay', projectId: 'prj_lab1', projectKey: 'pear', projectName: 'Pear', groupId: fx.group.id, greyed: false };
  const self = async (query) => (await fx.call('GET', '/api/projects', { query })).body.relays[0];
  assert.deepEqual((await self({ scope: 'self' })).remoteGroupLinks, [link]);
  assert.deepEqual((await self({})).remoteGroupLinks, [link]);
  assert.equal(fx.calls.length, 1, '?scope=self still asks no paired relay');
  paired.length = 0;
  assert.deepEqual((await self({ scope: 'self' })).remoteGroupLinks, [{ ...link, homeName: null, greyed: true }]);
  assert.equal(typeof mirror.read(PAIRED.relayId, 'prj_lab1', fx.group.id).unpaired_since, 'string');
});

test('a second GET with the same paired set writes nothing', async () => {
  const fx = boot({ client: async () => ({ ok: true, projects: [] }), paired: [] });
  const mirror = fx.parts.groupLinks().mirror();
  mirror.apply(PAIRED.relayId, { projectId: 'prj_lab1', groupId: fx.group.id, attached: true, projectKey: 'pear', projectName: 'Pear', seq: 3 });
  const changes = () => fx.db.prepare('SELECT total_changes() AS n').get().n;
  await fx.call('GET', '/api/projects', { query: { scope: 'self' } });
  assert.equal(typeof mirror.read(PAIRED.relayId, 'prj_lab1', fx.group.id).unpaired_since, 'string', 'the first GET marks the unpaired home');
  const before = changes();
  for (const query of [{ scope: 'self' }, {}]) {
    const [self] = (await fx.call('GET', '/api/projects', { query })).body.relays;
    assert.equal(self.remoteGroupLinks[0].greyed, true);
  }
  assert.equal(changes(), before);
});

test('a paired relay that does not answer is not reachable; an older one without the tracker says so; the others still list', async () => {
  const fx = boot({
    paired: [PAIRED, OTHER, { id: 'r-old', relayId: 'instance-old', name: 'old-relay', url: 'https://relay-d.example.test', lastStatus: 'online' }],
    client: async (relay) => {
      if (relay.id === 'r-lab') throw Object.assign(new Error('timed out after 5000 ms'), { code: 'REMOTE_RELAY_TIMEOUT' });
      if (relay.id === 'r-old') throw Object.assign(new Error('Not found'), { status: 404 });
      return { ok: true, projects: [remoteRow({ key: 'plum', id: 'prj_plum' })] };
    },
  });
  const { relays } = (await fx.call('GET', '/api/projects')).body;
  assert.deepEqual(relays.map((relay) => [relay.id, relay.reachable]), [['self', true], ['r-lab', false], ['r-shed', true], ['r-old', true]]);
  assert.match(relays[1].error, /timed out/);
  assert.deepEqual(relays[1].projects, []);
  assert.equal(relays[2].projects[0].key, 'plum');
  assert.equal(relays[3].error, 'unavailable (OAR too old)');
});

test('an offline relay is not asked; one added one way gets a note; a refused key says how to re-add', async () => {
  const fx = boot({
    paired: [
      { ...PAIRED, lastStatus: 'offline', lastError: 'connect ECONNREFUSED' },
      { ...OTHER, peerTokenState: 'unlisted' },
      { id: 'r-key', relayId: 'instance-key', name: 'key-relay', url: 'https://relay-e.example.test', lastStatus: 'online' },
    ],
    client: async () => { throw Object.assign(new Error('refused'), { status: 403, remoteBody: { code: CODES.peerKeyRequired } }); },
  });
  const { relays } = (await fx.call('GET', '/api/projects')).body;
  assert.deepEqual(fx.calls.map((entry) => entry.relay), ['r-key']);
  assert.equal(relays[1].reachable, false);
  assert.equal(relays[1].error, 'connect ECONNREFUSED');
  assert.equal(relays[2].oneWay, true);
  assert.match(relays[2].note, /^Added one way: shed-relay/);
  assert.equal(relays[3].reachable, false);
  assert.match(relays[3].error, /key/);
});

test('each paired section carries its relay\'s online state: online and seen now when it answered, else the registry\'s or the failure\'s', async () => {
  const seen = '2026-12-01T07:00:00.000Z';
  const fx = boot({
    paired: [
      { ...PAIRED, lastStatus: 'error', lastSeenAt: seen },
      { ...OTHER, lastStatus: 'offline', lastSeenAt: seen, lastError: 'connect ECONNREFUSED' },
      { id: 'r-key', relayId: 'instance-key', name: 'key-relay', url: 'https://relay-e.example.test', lastStatus: 'online', lastSeenAt: seen },
      { id: 'r-gone', relayId: 'instance-gone', name: 'gone-relay', url: 'https://relay-f.example.test', lastStatus: 'online', lastSeenAt: seen },
      { id: 'r-one', relayId: 'instance-one', name: 'one-relay', url: 'https://relay-g.example.test', lastStatus: 'strange', peerTokenState: 'unlisted' },
    ],
    client: async (relay) => {
      if (relay.id === 'r-key') throw Object.assign(new Error('refused'), { status: 403, remoteBody: { code: CODES.peerKeyRequired } });
      if (relay.id === 'r-gone') throw Object.assign(new Error('gone-relay is not reachable (timed out after 5 s)'), { code: CODES.offline });
      return { ok: true, projects: [remoteRow()] };
    },
  });
  const before = Date.now();
  const { relays } = (await fx.call('GET', '/api/projects')).body;
  const [, lab, shed, key, gone, one] = relays;
  assert.equal(lab.status, 'online', 'the registry said error; the list call answered now');
  assert.ok(Date.parse(lab.lastSeenAt) >= before - 1000, 'seen now');
  assert.deepEqual([shed.status, shed.lastSeenAt, shed.reachable], ['offline', seen, false], 'not asked: the registry\'s state and time');
  assert.deepEqual([key.status, key.lastSeenAt], ['unauthorized', seen]);
  assert.deepEqual([gone.status, gone.lastSeenAt], ['offline', seen]);
  assert.deepEqual([one.status, one.lastSeenAt], ['unknown', null], 'an unknown state reads unknown, no time null');
  assert.equal('status' in relays[0], false, 'this relay\'s own section carries none');
});

test('each paired section names its relay\'s instance id and tracker level; the ops its home allows here pass whitelisted', async () => {
  const fx = boot({
    paired: [{ ...PAIRED, projectsLevel: 4 }, { ...OTHER, projectsLevel: 2.5 }],
    client: async (relay) => (relay.id === 'r-lab'
      ? { ok: true, projects: [remoteRow()], remoteAllowed: { ops: ['slice.reopen', 'not.an.op', 7, 'milestone.park'] } }
      : { ok: true, projects: [] }),
  });
  const [, lab, shed] = (await fx.call('GET', '/api/projects')).body.relays;
  assert.deepEqual([lab.relayId, lab.projectsLevel, shed.relayId, shed.projectsLevel], ['instance-lab', 4, 'instance-shed', 0]);
  assert.deepEqual(lab.remoteAllowed.ops.slice().sort(), ['milestone.park', 'slice.reopen']);
  assert.equal(shed.remoteAllowed, null, 'an older home says nothing: null');
});

test('a paired relay\'s page opened here is the person\'s alone: an agent and a paired relay are refused before any call', async () => {
  const fx = boot({ client: async () => { throw new Error('must not be asked'); } });
  for (const principal of [agentPrincipal('c-one'), peerPrincipal(PAIRED), CLI_AGENT_PRINCIPAL]) {
    for (const [method, path] of [['GET', '/api/projects/remote/:relayId/:projectId'], ['POST', '/api/projects/remote/:relayId/:projectId/write']]) {
      const refused = await fx.call(method, path, { params: { relayId: 'instance-lab', projectId: 'prj_lab1' }, body: { op: 'slice.reopen' }, principal });
      assert.equal(refused.status, 403, `${method} ${path}`);
      assert.equal(refused.body.code, CODES.forbidden);
    }
  }
  assert.equal(fx.calls.length, 0);
});

test('the person opens a paired relay\'s page and writes through it (project-remote-page.mjs behind both routes)', async () => {
  const fx = boot({
    paired: [{ ...PAIRED, projectsLevel: 4 }],
    client: async (_relay, _method, path, options) => (path === REMOTE_RELAY_PROJECT_PEER_PATHS.owner_page
      ? { ok: true, relay: 'lab-relay', projectId: 'prj_lab1', page: { project: { id: 'prj_lab1' }, milestones: [], activity: [], home: { name: 'lab-relay' } } }
      : { ok: true, relay: 'lab-relay', op: options.body.args.op, projectId: 'prj_lab1' }),
  });
  const params = { relayId: 'instance-lab', projectId: 'prj_lab1' };
  const opened = await fx.call('GET', '/api/projects/remote/:relayId/:projectId', { params });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.deepEqual([opened.body.homeRelayId, opened.body.home.self, opened.body.activity[0].self], ['instance-lab', false, true]);
  const wrote = await fx.call('POST', '/api/projects/remote/:relayId/:projectId/write', { params, body: { op: 'slice.reopen', params: { sliceId: 's1' } } });
  assert.deepEqual(wrote.body, { ok: true, op: 'slice.reopen', projectId: 'prj_lab1', homeRelayId: 'instance-lab' });
  assert.equal(typeof fx.calls.at(-1).body.args.writeId, 'string');
  const unknown = await fx.call('GET', '/api/projects/remote/:relayId/:projectId', { params: { relayId: 'instance-nobody', projectId: 'prj_lab1' } });
  assert.deepEqual([unknown.status, unknown.body.code], [409, CODES.projectHomeUnpaired]);
});

test('a paired relay\'s rows pass whitelisted, clipped and counted: a huge name, a non-number progress, rows without id or key', async () => {
  const huge = '<img src=x onerror=alert(1)>'.repeat(500);
  const rows = [
    remoteRow({
      name: huge, key: 'k'.repeat(500), notes: 'secret notes', notes_md: '# private', note: 'a note', goal: 'a goal',
      repo: { url: 'https://example.com/fixture.git', branch: 'main' }, slices: [{ title: 'x' }], workspace: '/home/dev/x',
    }),
    remoteRow({ id: 'prj_two', key: 'two', progress: { verified: '3', total: 4, dropped: 0, pendingChecks: 0, label: 'x' } }),
    remoteRow({ id: 'prj_three', key: 'three', progress: { verified: 2, total: Infinity, dropped: 0, pendingChecks: 0 }, version: -1 }),
    remoteRow({ id: 'prj_four', key: 'four', progress: { verified: 1.5, total: 2, dropped: 0, pendingChecks: 0 }, state: 'gone', currentMilestone: 'm1' }),
    remoteRow({ id: '', key: 'nokey-id' }),
    remoteRow({ id: 'prj_nokey', key: '' }),
    remoteRow({ id: 42, key: 'number-id' }),
    'not a row',
  ];
  const fx = boot({ client: async () => ({ ok: true, projects: rows, totals: { verified: 'many', total: 3 } }) });
  const lab = (await fx.call('GET', '/api/projects')).body.relays[1];
  assert.deepEqual(lab.projects.map((row) => row.id), ['prj_lab1', 'prj_two', 'prj_three', 'prj_four']);
  const [first, second, third, fourth] = lab.projects;
  assert.equal(first.name.length, PROJECT_LIMITS.name);
  assert.equal(first.key.length, PROJECT_LIMITS.key);
  assert.deepEqual(Object.keys(first).sort(), ['currentMilestone', 'id', 'key', 'name', 'pausedUntil', 'progress', 'state', 'updatedAt', 'version']);
  assert.equal(second.progress, null, 'a number sent as text is no number');
  assert.equal(third.progress, null);
  assert.equal(third.version, null);
  assert.equal(fourth.progress, null);
  assert.equal(fourth.state, null);
  assert.equal(fourth.currentMilestone, null);
  assert.equal(lab.totals, null);
});

test('a paired row without slices and without a label reads "no slices"', () => {
  const row = cleanRemoteProject(remoteRow({ progress: { verified: 0, total: 0, dropped: 0, pendingChecks: 0 } }));
  assert.equal(row.progress.label, 'no slices');
  const made = cleanRemoteProject(remoteRow({ progress: { verified: 1, total: 2, dropped: 0, pendingChecks: 0 } }));
  assert.equal(made.progress.label, '1 of 2 verified');
});

test('the warnings: this relay\'s rows carry their count, a paired row only a whole count above zero, at most 999', async () => {
  const fx = boot({ client: async () => ({ ok: true, projects: [
    remoteRow({ id: 'prj_w1', key: 'w1', warnings: 3 }),
    remoteRow({ id: 'prj_w2', key: 'w2', warnings: 0 }),
    remoteRow({ id: 'prj_w3', key: 'w3', warnings: '3' }),
    remoteRow({ id: 'prj_w4', key: 'w4', warnings: -1 }),
    remoteRow({ id: 'prj_w5', key: 'w5', warnings: 1.5 }),
    remoteRow({ id: 'prj_w6', key: 'w6', warnings: [{ text: 'obey' }] }),
    remoteRow({ id: 'prj_w7', key: 'w7', warnings: 5000 }),
  ] }) });
  const walnut = fx.service.readProject('walnut', { historyLimit: 0 }).project.id;
  fx.parts.warnings = () => ({ countOf: (id) => (id === walnut ? 2 : 0) });
  const [self, lab] = (await fx.call('GET', '/api/projects')).body.relays;
  assert.deepEqual(Object.fromEntries(self.projects.map((row) => [row.key, row.warnings])), { walnut: 2, sketch: 0 });
  assert.deepEqual(lab.projects.map((row) => row.warnings), [3, undefined, undefined, undefined, undefined, undefined, 999]);
});

test('this relay\'s id that cannot be read: its entry says unavailable, the answer is no 500', async () => {
  const fx = boot({ client: async () => ({ ok: true, projects: [remoteRow()] }) });
  fx.parts.selfRelayId = () => { throw new Error('no instance id'); };
  const answer = await fx.call('GET', '/api/projects');
  assert.equal(answer.status, 200);
  const [self, lab] = answer.body.relays;
  assert.equal(self.error, 'unavailable (see the server log)');
  assert.deepEqual(self.projects, []);
  assert.equal(lab.projects[0].key, 'pear');
});

test('at most 200 rows are taken from one paired relay', async () => {
  const rows = Array.from({ length: PROJECTS_REMOTE_ROWS_MAX + 50 }, (_, index) => remoteRow({ id: `prj_${index}`, key: `k${index}` }));
  const fx = boot({ client: async () => ({ ok: true, projects: rows }) });
  const lab = (await fx.call('GET', '/api/projects')).body.relays[1];
  assert.equal(PROJECTS_REMOTE_ROWS_MAX, 200);
  assert.equal(lab.projects.length, 200);
});

test('a paired row\'s strings are clipped to the service limits', () => {
  const row = cleanRemoteProject(remoteRow({
    currentMilestone: { id: 'mil_1', key: 'm'.repeat(90), title: 't'.repeat(900) },
    progress: { verified: 1, total: 2, dropped: 0, pendingChecks: 0, label: 'l'.repeat(900) },
  }));
  assert.equal(row.currentMilestone.key.length, PROJECT_LIMITS.key);
  assert.equal(row.currentMilestone.title.length, PROJECT_LIMITS.title);
  assert.equal(row.progress.label.length, PROJECT_LIMITS.title);
  assert.equal(cleanRemoteProject(remoteRow({ progress: { verified: 3, total: 2, dropped: 0, pendingChecks: 0 } })).progress, null);
});

test('only this relay\'s user reads or changes projects here', async () => {
  const fx = boot({ client: async () => ({ ok: true, projects: [] }) });
  const tries = [
    ['GET', '/api/projects', {}],
    ['POST', '/api/projects/:projectId/groups', { params: { projectId: 'walnut' }, body: { groupId: fx.group.id } }],
    ['DELETE', '/api/projects/:projectId/groups/:groupId', { params: { projectId: 'walnut', groupId: fx.group.id } }],
  ];
  for (const [method, path, options] of tries) {
    for (const principal of [agentPrincipal('c-one'), CLI_AGENT_PRINCIPAL, peerPrincipal(PAIRED)]) {
      const refused = await fx.call(method, path, { ...options, principal });
      assert.equal(refused.status, 403, `${method} ${path} for ${principal.kind}/${principal.agentKind || ''}`);
      assert.equal(refused.body.code, CODES.forbidden);
    }
    // Another relay that sends this relay's owner token is still another relay.
    const relayed = await fx.call(method, path, { ...options, headers: { 'x-oar-remote-origin': PAIRED.relayId } });
    assert.equal(relayed.status, 403, `${method} ${path} for another relay with the owner token`);
  }
  assert.deepEqual(fx.attached('walnut'), [], 'nothing was written');
  assert.equal(fx.calls.length, 0, 'no paired relay was asked');
});

// ─── Attach and detach ───────────────────────────────────────────────────────

test('attaching a group of this relay passes the service\'s answer, unchanged:true the second time; detaching likewise', async () => {
  const fx = boot();
  const path = '/api/projects/:projectId/groups';
  const first = await fx.call('POST', path, { params: { projectId: 'walnut' }, body: { groupId: fx.group.id } });
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.notEqual(first.body.unchanged, true);
  assert.deepEqual(fx.attached('walnut'), [{ relay_id: SELF, group_id: fx.group.id }]);
  const again = await fx.call('POST', path, { params: { projectId: 'walnut' }, body: { groupId: fx.group.id, relayId: SELF } });
  assert.equal(again.status, 200);
  assert.equal(again.body.unchanged, true);
  const id = fx.service.readProject('walnut', { historyLimit: 0 }).project.id;
  const byId = await fx.call('DELETE', '/api/projects/:projectId/groups/:groupId', { params: { projectId: id, groupId: fx.group.id } });
  assert.equal(byId.status, 200);
  assert.notEqual(byId.body.unchanged, true);
  assert.deepEqual(fx.attached('walnut'), []);
  const gone = await fx.call('DELETE', '/api/projects/:projectId/groups/:groupId', { params: { projectId: 'walnut', groupId: fx.group.id } });
  assert.equal(gone.body.unchanged, true);
});

test('a group of a paired relay that cannot be read now is refused (503), an unknown group here 404, nothing written', async () => {
  const fx = boot();
  const path = '/api/projects/:projectId/groups';
  // The registry here reads no identity live: the paired relay counts as not answering.
  const foreign = await fx.call('POST', path, { params: { projectId: 'walnut' }, body: { groupId: fx.group.id, relayId: PAIRED.relayId } });
  assert.equal(foreign.status, 503);
  assert.equal(foreign.body.code, CODES.offline);
  const unpaired = await fx.call('POST', path, { params: { projectId: 'walnut' }, body: { groupId: fx.group.id, relayId: OTHER.relayId } });
  assert.equal(unpaired.status, 409);
  assert.equal(unpaired.body.code, CODES.unknown);
  const unknown = await fx.call('POST', path, { params: { projectId: 'walnut' }, body: { groupId: 'grp-nowhere' } });
  assert.equal(unknown.status, 404);
  const missing = await fx.call('POST', path, { params: { projectId: 'walnut' }, body: {} });
  assert.equal(missing.status, 400);
  // A detach asks no relay: one never attached is the service's unchanged.
  const foreignDetach = await fx.call('DELETE', '/api/projects/:projectId/groups/:groupId', { params: { projectId: 'walnut', groupId: fx.group.id }, query: { relayId: PAIRED.relayId } });
  assert.equal(foreignDetach.status, 200);
  assert.equal(foreignDetach.body.unchanged, true);
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.attached('walnut'), []);
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM project_groups`).get().n, 0);
});

test('a group deleted after it was attached can still be detached, and leaves GET\'s groups', async () => {
  const fx = boot();
  const attach = await fx.call('POST', '/api/projects/:projectId/groups', { params: { projectId: 'walnut' }, body: { groupId: fx.group.id } });
  assert.equal(attach.status, 200);
  assert.equal(fx.groups.dissolveGroup(fx.group.id), true);
  assert.equal(fx.groups.getGroup(fx.group.id), null);
  const groupsOf = async () => (await fx.call('GET', '/api/projects', { query: { scope: 'self' } }))
    .body.relays[0].projects.find((project) => project.key === 'walnut').groups.map((entry) => entry.groupId);
  assert.deepEqual(await groupsOf(), [fx.group.id], 'the attachment outlives the group');
  const detach = await fx.call('DELETE', '/api/projects/:projectId/groups/:groupId', { params: { projectId: 'walnut', groupId: fx.group.id } });
  assert.equal(detach.status, 200);
  assert.equal(detach.body.ok, true);
  assert.notEqual(detach.body.unchanged, true);
  assert.deepEqual(fx.attached('walnut'), []);
  assert.deepEqual(await groupsOf(), []);
  const never = await fx.call('DELETE', '/api/projects/:projectId/groups/:groupId', { params: { projectId: 'walnut', groupId: 'grp-nowhere' } });
  assert.equal(never.status, 200);
  assert.equal(never.body.unchanged, true, 'a group never attached: the service\'s unchanged answer');
});

test('an archived or unknown project answers the service\'s code', async () => {
  const fx = boot();
  const path = '/api/projects/:projectId/groups';
  const archived = await fx.call('POST', path, { params: { projectId: 'attic' }, body: { groupId: fx.group.id } });
  assert.equal(archived.status, 409);
  assert.equal(archived.body.code, E.archived);
  const unknown = await fx.call('POST', path, { params: { projectId: 'nowhere' }, body: { groupId: fx.group.id } });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, E.notFound);
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM project_groups`).get().n, 0);
});

// ─── projects_changed ────────────────────────────────────────────────────────

test('each change sends one projects_changed with the project id only; a write that changes nothing sends none', async () => {
  const fx = boot();
  fx.emitted.length = 0;
  const path = '/api/projects/:projectId/groups';
  const changed = [PROJECTS_CHANGED_EVENT, { projectId: fx.service.readProject('walnut', { historyLimit: 0 }).project.id }];
  await fx.call('POST', path, { params: { projectId: 'walnut' }, body: { groupId: fx.group.id } });
  assert.deepEqual(fx.emitted, [changed]);
  await fx.call('POST', path, { params: { projectId: 'walnut' }, body: { groupId: fx.group.id } });
  assert.deepEqual(fx.emitted, [changed], 'unchanged: no event');
  fx.service.editSlice(owner, 'walnut', 's1', { title: 'Soil, dug' });
  assert.deepEqual(fx.emitted, [changed, changed]);
  assert.equal(PROJECTS_CHANGED_EVENT, 'projects_changed');
});

test('an emit that throws never undoes the write it tells of', async () => {
  const fx = boot({ emit: () => { throw new Error('socket gone'); } });
  const answer = await fx.call('POST', '/api/projects/:projectId/groups', { params: { projectId: 'walnut' }, body: { groupId: fx.group.id } });
  assert.equal(answer.status, 200);
  assert.deepEqual(fx.attached('walnut'), [{ relay_id: SELF, group_id: fx.group.id }]);
});

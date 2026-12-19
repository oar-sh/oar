import test from 'node:test';
import assert from 'node:assert/strict';

import { REMOTE_RELAY_PROJECT_PEER_PATHS as PEER } from '../../shared/remote-relay-contract.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { PROJECTS_WITH_GROUP_LINKS } from '../services/project-group-links.mjs';
import { GROUPS_PATH } from '../services/remote-relay-group-gate.mjs';
import { IDS, NAMES, addConversation, assertMoved, owner, quiet, world } from '../services/project-move-test-harness.mjs';
import { withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// A session group attached across relays, end to end with real relays in one
// process (project-move-test-harness.mjs): tin keeps "quince", oak and elm
// are paired with it and with each other, all at tracker level 5. Each relay
// has its own project routes; a call between relays goes through the real
// dispatcher, and a relay's group list (GROUPS_PATH, not a project peer
// path) is answered from that relay's own groups.

const READ = '/api/projects/remote/:relayId/:projectId';
const WRITE = '/api/projects/remote/:relayId/:projectId/write';
const settle = () => new Promise((resolve) => setImmediate(resolve));

function boot() {
  const w = world();
  for (const name of NAMES) {
    const relay = w[name];
    relay.identity.remoteRelays.projects = PROJECTS_WITH_GROUP_LINKS;
    for (const entry of relay.entries) Object.assign(entry, { projectsLevel: PROJECTS_WITH_GROUP_LINKS, lastStatus: 'online' });
    // The live identity read of an attach: what the other relay says of itself now.
    relay.registry.check = async (id) => {
      const entry = relay.registry.get(id);
      const other = NAMES.find((key) => IDS[key] === entry?.relayId);
      if (!other || w.offline.has(other)) return { ...entry, lastStatus: 'offline' };
      return { ...entry, lastStatus: 'online', relayId: IDS[other], projectsLevel: w[other].identity.remoteRelays.projects };
    };
  }
  const route = w.route;
  w.route = async (from, entry, method, path, opts) => {
    if (method === 'GET' && path === GROUPS_PATH) {
      const to = NAMES.find((key) => IDS[key] === entry?.relayId);
      w.log.push({ from, to, method, path, body: null });
      return { ok: true, groups: w[to].db.prepare('SELECT id, name FROM conversation_groups ORDER BY id').all() };
    }
    return route(from, entry, method, path, opts);
  };
  addConversation(w.elm.db, 'c-elm-hand');
  const groups = Object.fromEntries(NAMES.map((name) => [name, createConversationGroupRepository(w[name].db)]));
  const routes = Object.fromEntries(NAMES.map((name) => [name, mount(w, name, groups[name])]));
  const call = (name) => async (method, path, { body = {}, params = {}, query = {} } = {}) => {
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await routes[name].get(`${method} ${path}`)(withPrincipal({ body, headers: {}, params, query }), res);
    return captured;
  };
  const relays = Object.fromEntries(NAMES.map((name) => [name, call(name)]));
  const mirror = (name) => w[name].parts.groupLinks().mirror();
  // The notices go out after the answer: wait until `done()` holds.
  const until = async (done, what) => {
    for (let i = 0; i < 50 && !done(); i += 1) await settle();
    assert.ok(done(), what);
  };
  const attachedOn = (name, groupId) => mirror(name).read(IDS.tin, w.quince.id, groupId)?.attached === 1;
  const tinPage = async () => (await relays.tin('GET', '/api/projects/:projectId', { params: { projectId: 'quince' }, query: { paired: '1' } })).body;
  const remotePage = async (name) => {
    const answer = await relays[name]('GET', READ, { params: { relayId: IDS.tin, projectId: 'quince' } });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const homeRows = () => w.tin.db.prepare('SELECT relay_id, group_id FROM project_groups WHERE project_id = ? ORDER BY relay_id, group_id').all(w.quince.id);
  return { w, groups, relays, mirror, until, attachedOn, tinPage, remotePage, homeRows };
}

// One relay's project routes, as the server registers them.
function mount(w, name, groups) {
  const relay = w[name];
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  registerProjectRoutes(app, {
    auth: (_req, _res, next) => next(),
    db: relay.db,
    parts: relay.parts,
    conversationGroups: { getGroup: (id) => groups.getGroup?.(id) || relay.db.prepare('SELECT id, name FROM conversation_groups WHERE id = ?').get(id) || null },
    remoteRelayRegistry: relay.registry,
    remoteRelayClient: relay.client,
    remoteRelayInbound: { listRelays: () => relay.entries, selfNames: () => [`${name}-test`], inboundEnabled: () => true },
    logger: quiet,
  });
  return routes;
}

const sessionsOf = (entry) => (entry?.sessions || []).map((row) => [row.id, row.via || 'ref', row.groupId || null]);

// oak's group, attached the three ways the person can: from tin's own page,
// from oak's group menu, and from oak's remote page of quince. The menu and
// the remote page send the same owner write (the menu names the project by
// id, the page by what it opened).
const WAYS = {
  'tin\'s page': (fx, groupId) => fx.relays.tin('POST', '/api/projects/:projectId/groups', { params: { projectId: 'quince' }, body: { relayId: IDS.oak, groupId } }),
  'oak\'s group menu': (fx, groupId) => fx.relays.oak('POST', WRITE, { params: { relayId: IDS.tin, projectId: fx.w.quince.id }, body: { op: 'group.attach', params: {}, body: { groupId, relayId: IDS.oak } } }),
  'oak\'s remote page': (fx, groupId) => fx.relays.oak('POST', WRITE, { params: { relayId: IDS.tin, projectId: 'quince' }, body: { op: 'group.attach', params: {}, body: { groupId, relayId: IDS.oak } } }),
};

for (const [way, attach] of Object.entries(WAYS)) {
  test(`oak's group attached to tin's project from ${way}: its sessions on both pages, its line on oak, detached from the other side`, async () => {
    const fx = boot();
    const { w } = fx;
    const group = fx.groups.oak.createGroup({ name: 'Oak pruners', conversationIds: ['c-b'] });

    const answer = await attach(fx, group.id);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.ok, true);
    assert.deepEqual(fx.homeRows(), [{ relay_id: IDS.oak, group_id: group.id }, { relay_id: IDS.tin, group_id: 'grp_orchard' }]);
    assert.ok(w.log.some((row) => row.from === 'tin' && row.to === 'oak' && row.path === GROUPS_PATH), 'tin read oak\'s groups first');
    await fx.until(() => fx.attachedOn('oak', group.id), 'oak\'s mirror has the attach');

    // tin's page: oak's group sessions in oak's part, in full.
    const home = await fx.tinPage();
    const oakPart = home.activity.find((entry) => entry.relayId === IDS.oak);
    assert.deepEqual(sessionsOf(oakPart), [['c-b', 'group', group.id]], JSON.stringify(oakPart));
    assert.equal(oakPart.sessions[0].title, 'c-b');
    assert.ok(home.groups.some((row) => row.relayId === IDS.oak && row.groupId === group.id));

    // oak's remote page: its own part fresh, with its group's sessions and name.
    const there = await fx.remotePage('oak');
    assert.equal(there.activity[0].self, true);
    assert.equal(there.activity[0].relayId, IDS.oak);
    assert.deepEqual(sessionsOf(there.activity[0]), [['c-b', 'group', group.id]]);
    assert.equal(there.activity.filter((entry) => entry.relayId === IDS.oak).length, 1, 'oak once');
    assert.equal(there.groups.find((row) => row.groupId === group.id).name, 'Oak pruners');

    // oak's sidebar line names tin's project.
    const list = (await fx.relays.oak('GET', '/api/projects', { query: { scope: 'self' } })).body.relays[0];
    assert.deepEqual(list.remoteGroupLinks, [{ homeRelayId: IDS.tin, homeName: 'tin-test', projectId: w.quince.id, projectKey: 'quince', projectName: 'Quince Orchard', groupId: group.id, greyed: false }]);

    // Detached from the side it was not attached from.
    const detach = way === 'tin\'s page'
      ? await fx.relays.oak('POST', WRITE, { params: { relayId: IDS.tin, projectId: 'quince' }, body: { op: 'group.detach', params: { groupId: group.id, relayId: IDS.oak }, body: {} } })
      : await fx.relays.tin('DELETE', '/api/projects/:projectId/groups/:groupId', { params: { projectId: 'quince', groupId: group.id }, query: { relayId: IDS.oak } });
    assert.equal(detach.status, 200, JSON.stringify(detach.body));
    assert.deepEqual(fx.homeRows(), [{ relay_id: IDS.tin, group_id: 'grp_orchard' }]);
    await fx.until(() => fx.mirror('oak').read(IDS.tin, w.quince.id, group.id)?.attached === 0, 'oak\'s mirror has the detach');
    // (tin's next ask of oak is throttled by the clock; its page lists the group no more.)
    assert.equal((await fx.tinPage()).groups.some((row) => row.groupId === group.id), false);
    assert.deepEqual(sessionsOf((await fx.remotePage('oak')).activity[0]), []);
    assert.equal('remoteGroupLinks' in (await fx.relays.oak('GET', '/api/projects', { query: { scope: 'self' } })).body.relays[0], false);
  });
}

test('a third relay: elm\'s group on tin\'s project, seen from oak, is elm\'s name and counts only', async () => {
  const fx = boot();
  const { w } = fx;
  const elmGroup = fx.groups.elm.createGroup({ name: 'Elm hands', conversationIds: ['c-elm-hand'] });
  const oakGroup = fx.groups.oak.createGroup({ name: 'Oak pruners', conversationIds: ['c-b'] });
  for (const [relayId, groupId] of [[IDS.elm, elmGroup.id], [IDS.oak, oakGroup.id]]) {
    const answer = await fx.relays.tin('POST', '/api/projects/:projectId/groups', { params: { projectId: 'quince' }, body: { relayId, groupId } });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  }
  await fx.until(() => fx.attachedOn('elm', elmGroup.id) && fx.attachedOn('oak', oakGroup.id), 'both mirrors have their attach');

  // On tin, elm's part in full.
  const home = await fx.tinPage();
  assert.deepEqual(sessionsOf(home.activity.find((entry) => entry.relayId === IDS.elm)), [['c-elm-hand', 'group', elmGroup.id]]);

  // From oak: elm reduced to its name and counts; its group unnamed.
  const there = await fx.remotePage('oak');
  const elmPart = there.activity.find((entry) => entry.relayId === IDS.elm);
  assert.deepEqual({ ...elmPart, seenAt: typeof elmPart.seenAt }, {
    relayId: IDS.elm, name: 'elm-test', reachable: true, seenAt: 'string', counts: { sessionsRunning: 0, sessionsTotal: 1, cardsOpen: 0 },
  });
  assert.deepEqual(there.groups.filter((row) => row.relayId === IDS.elm), [{ relayId: IDS.elm, relayName: 'elm-test' }]);
  assert.equal(JSON.stringify(there).includes(elmGroup.id), false, 'elm\'s group id nowhere');
  assert.equal(JSON.stringify(there).includes('Elm hands'), false, 'elm\'s group name nowhere');
  assert.equal(JSON.stringify(there).includes('c-elm-hand'), false, 'elm\'s session nowhere');
  // oak's own part is still in full, and only oak's own line is on oak.
  assert.deepEqual(sessionsOf(there.activity[0]), [['c-b', 'group', oakGroup.id]]);
  const list = (await fx.relays.oak('GET', '/api/projects', { query: { scope: 'self' } })).body.relays[0];
  assert.deepEqual(list.remoteGroupLinks.map((row) => row.groupId), [oakGroup.id]);
  assert.deepEqual(fx.mirror('oak').read(IDS.tin, w.quince.id, elmGroup.id), null, 'oak keeps no row of elm\'s group');
});

// A move of quince: each relay's mirror rows follow the project's new home.
async function moveTo(fx, name) {
  const answer = await fx.w.tin.tool().moveProject(owner, 'quince', { toRelayId: IDS[name] });
  assert.equal(answer.state, 'moved', JSON.stringify(answer));
  assert.equal(answer.homeRelayId, IDS[name]);
}
const settled = async (times = 20) => { for (let i = 0; i < times; i += 1) await settle(); };
const sidebar = async (fx, name) => (await fx.relays[name]('GET', '/api/projects', { query: { scope: 'self' } })).body.relays[0];
const moveLines = (relay) => relay.logs.filter((line) => line.includes('group link move:'));
async function attachOak(fx) {
  const group = fx.groups.oak.createGroup({ name: 'Oak pruners', conversationIds: ['c-b'] });
  const answer = await WAYS['tin\'s page'](fx, group.id);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await fx.until(() => fx.attachedOn('oak', group.id), 'oak\'s mirror has the attach');
  return group.id;
}

test('a move (c): the old home keeps its own group as a row of the new home, and the new home can detach it', async () => {
  const fx = boot();
  const { w } = fx;
  await moveTo(fx, 'elm');
  assertMoved(w);

  const row = fx.mirror('tin').read(IDS.elm, w.quince.id, 'grp_orchard');
  assert.deepEqual({ attached: row?.attached, seq: row?.home_seq, key: row?.project_key, name: row?.project_name }, { attached: 1, seq: 0, key: 'quince', name: 'Quince Orchard' });
  assert.deepEqual((await sidebar(fx, 'tin')).remoteGroupLinks, [{ homeRelayId: IDS.elm, homeName: 'elm-test', projectId: w.quince.id, projectKey: 'quince', projectName: 'Quince Orchard', groupId: 'grp_orchard', greyed: false }]);

  // elm detaches tin's group: tin's row (of elm) says so.
  const detach = await fx.relays.elm('DELETE', '/api/projects/:projectId/groups/:groupId', { params: { projectId: 'quince', groupId: 'grp_orchard' }, query: { relayId: IDS.tin } });
  assert.equal(detach.status, 200, JSON.stringify(detach.body));
  await fx.until(() => fx.mirror('tin').read(IDS.elm, w.quince.id, 'grp_orchard')?.attached === 0, 'tin\'s row of elm has the detach');
  assert.ok(fx.mirror('tin').read(IDS.elm, w.quince.id, 'grp_orchard').home_seq >= 1);
});

test('a move (d): the new home forgets its rows of the project, the old home mirrors its own group', async () => {
  const fx = boot();
  const { w } = fx;
  const groupId = await attachOak(fx);
  await moveTo(fx, 'oak');
  assert.equal(w.oak.service().readProject('quince').project.id, w.quince.id);

  assert.equal(fx.mirror('oak').read(IDS.tin, w.quince.id, groupId), null, 'oak keeps no row of the old home');
  assert.deepEqual(w.oak.db.prepare('SELECT relay_id, group_id FROM project_groups WHERE project_id = ? ORDER BY relay_id, group_id').all(w.quince.id),
    [{ relay_id: IDS.oak, group_id: groupId }, { relay_id: IDS.tin, group_id: 'grp_orchard' }]);
  assert.equal('remoteGroupLinks' in await sidebar(fx, 'oak'), false);
  assert.equal(fx.mirror('tin').read(IDS.oak, w.quince.id, 'grp_orchard')?.attached, 1);
  await settled();
  assert.deepEqual(w.sent(PEER.group_link).filter((row) => row.from === 'oak'), [], 'nobody else to tell');
});

test('a move (a): the new home tells a third relay with a group attached, whose row of the old home goes', async () => {
  const fx = boot();
  const { w } = fx;
  const groupId = await attachOak(fx);
  await moveTo(fx, 'elm');
  assertMoved(w);

  await fx.until(() => fx.mirror('oak').read(IDS.elm, w.quince.id, groupId)?.attached === 1, 'oak\'s mirror has elm\'s notice');
  assert.equal(fx.mirror('oak').read(IDS.tin, w.quince.id, groupId), null, 'oak\'s row of tin is gone');
  assert.deepEqual((await sidebar(fx, 'oak')).remoteGroupLinks.map((row) => [row.homeRelayId, row.homeName, row.groupId]), [[IDS.elm, 'elm-test', groupId]]);
  assert.deepEqual(w.sent(PEER.group_link).filter((row) => row.from === 'elm').map((row) => [row.to, row.body.args.groupId, row.body.args.attached]), [['oak', groupId, true]]);
});

test('a move (e): a third relay unreachable at the move keeps the old home, and its next tap repoints it', async () => {
  const fx = boot();
  const { w } = fx;
  const groupId = await attachOak(fx);
  w.offline.add('oak');
  await moveTo(fx, 'elm');
  assertMoved(w);
  await settled();
  assert.equal(fx.mirror('oak').read(IDS.tin, w.quince.id, groupId)?.attached, 1, 'oak still names tin');
  assert.ok(moveLines(w.elm).some((line) => line.includes('not told')), w.elm.logs.join('\n'));

  w.offline.delete('oak');
  const tap = await fx.relays.oak('GET', READ, { params: { relayId: IDS.tin, projectId: w.quince.id } });
  assert.equal(tap.body.code, 'PROJECT_MOVED', JSON.stringify(tap.body));
  const row = fx.mirror('oak').read(IDS.elm, w.quince.id, groupId);
  assert.deepEqual({ attached: row?.attached, seq: row?.home_seq }, { attached: 1, seq: 0 });
  assert.equal(fx.mirror('oak').read(IDS.tin, w.quince.id, groupId), null);
});

test('a move whose import fails after it landed tells nobody, and the new home keeps its rows', async () => {
  const fx = boot();
  const { w } = fx;
  const groupId = await attachOak(fx);
  const links = w.elm.parts.groupLinks();
  const moved = links.moved;
  links.moved = (args) => { moved(args); throw new Error('after land'); };
  const elmGroup = fx.groups.elm.createGroup({ name: 'Elm hands', conversationIds: ['c-elm-hand'] }).id;
  fx.mirror('elm').apply(IDS.tin, { projectId: w.quince.id, groupId: elmGroup, attached: true, seq: 1 });
  const before = fx.mirror('elm').read(IDS.tin, w.quince.id, elmGroup);
  assert.equal(before?.attached, 1);
  await assert.rejects(w.tin.tool().moveProject(owner, 'quince', { toRelayId: IDS.elm }));
  await settled(40);
  assert.equal(w.elm.count('projects', w.quince.id), 0, 'the import rolled back');
  assert.deepEqual(w.sent(PEER.group_link).filter((row) => row.from === 'elm'), []);
  assert.deepEqual(fx.mirror('elm').read(IDS.tin, w.quince.id, elmGroup), before, 'elm\'s forget rolled back');
  assert.equal(fx.mirror('oak').read(IDS.tin, w.quince.id, groupId)?.attached, 1);
});

test('a move: a sender that throws neither fails nor holds up the move, and nothing is tried again', async () => {
  const fx = boot();
  const { w } = fx;
  const groupId = await attachOak(fx);
  let calls = 0;
  w.elm.parts.groupLinks().sender().send = () => { calls += 1; throw new Error('boom'); };
  await moveTo(fx, 'elm');
  assertMoved(w);
  await settled(40);
  assert.equal(calls, 1);
  assert.equal(moveLines(w.elm).length, 1, w.elm.logs.join('\n'));
  assert.equal(fx.mirror('oak').read(IDS.tin, w.quince.id, groupId)?.attached, 1, 'oak was not told');
});

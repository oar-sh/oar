import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { pageHistoryRow } from '../services/project-page.mjs';
import { PROJECT_ERRORS as E } from '../services/project-service.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// The owner's milestones, slices and links on a project's page: add, change,
// close, reopen, park, unpark, drop, and remove a link, each with the
// version the page showed.

const SELF = 'instance-bench';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const P = '/api/projects/:projectId';
const M = `${P}/milestones/:milestoneId`;
const S = `${P}/slices/:sliceId`;

// walnut: m1 (s1, s2), m2 (empty), done (d1 dropped, closed).
function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut' });
  for (const [key, title] of [['m1', 'Beds'], ['m2', 'Paths'], ['done', 'Old']]) service.addMilestone(owner, 'walnut', { key, title });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's1', title: 'Soil' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's2', title: 'Seeds', state: 'ready' });
  service.addSlice(owner, 'walnut', { milestone: 'done', key: 'd1', title: 'd1' });
  service.setSliceState(owner, 'walnut', 'd1', { state: 'dropped', note: 'not needed' });
  service.closeMilestone(owner, 'walnut', 'done');
  const link = service.addLink(owner, 'walnut', { kind: 'url', ref: 'https://example.com/beds', title: 'Bed plan', slice: 's1' }).linkId;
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
    await handler(withPrincipal({ body, headers, params: { projectId: 'walnut', ...params }, query: {} }, principal), res);
    return captured;
  }
  const read = () => service.readProject('walnut', { historyLimit: 0 });
  const milestone = (key) => read().milestones.find((row) => row.key === key);
  const slice = (key) => read().milestones.flatMap((row) => row.slices).find((row) => row.key === key);
  const rows = () => ({
    milestones: db.prepare('SELECT * FROM project_milestones ORDER BY key').all(),
    slices: db.prepare('SELECT * FROM project_slices ORDER BY key').all(),
    links: db.prepare('SELECT * FROM project_links ORDER BY id').all(),
    history: db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n,
  });
  const lastHistory = () => service.readHistory('walnut', { limit: 1 }).entries.at(-1);
  return { db, service, logs, call, read, milestone, slice, rows, lastHistory, link };
}

function same(fx, before) {
  assert.deepEqual(fx.rows(), before);
}

test('add a milestone with the project\'s version: after a milestone or last; a key taken, a stale version or a bad body changes nothing', async () => {
  const fx = boot();
  const added = await fx.call('POST', `${P}/milestones`, { body: { key: 'm3', title: 'Hedge', goal: 'Shelter', after: 'm1', version: fx.read().project.version } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.ok, true);
  assert.deepEqual(fx.read().milestones.map((row) => row.key), ['m1', 'm3', 'm2', 'done']);
  assert.deepEqual([fx.milestone('m3').title, fx.milestone('m3').goal], ['Hedge', 'Shelter']);
  assert.deepEqual([fx.lastHistory().action, fx.lastHistory().actor.kind], ['milestone.add', 'person']);
  assert.match(fx.logs.at(-1), /\[projects\] add milestone project=[\w-]+ → ok/);

  const before = fx.rows();
  const version = fx.read().project.version;
  for (const [name, body, status, code] of [
    ['key taken', { key: 'm1', title: 'Again', version }, 409, E.keyTaken],
    ['stale version', { key: 'm4', title: 'Late', version: version - 1 }, 409, E.conflict],
    ['no version', { key: 'm4', title: 'Late' }, 400, E.invalid],
    ['no title', { key: 'm4', version }, 400, E.invalid],
    ['title not text', { key: 'm4', title: 4, version }, 400, E.invalid],
  ]) {
    const answer = await fx.call('POST', `${P}/milestones`, { body });
    assert.equal(answer.status, status, `${name}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, code, name);
  }
  same(fx, before);
});

test('change a milestone: key, title and goal; a closed one keeps its key but takes a title; stale and empty bodies are refused', async () => {
  const fx = boot();
  const m2 = fx.milestone('m2');
  const changed = await fx.call('PATCH', M, { params: { milestoneId: 'm2' }, body: { key: 'paths', title: 'Gravel paths', goal: 'By spring', version: m2.version } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual([changed.body.milestoneId, changed.body.version], [m2.id, m2.version + 1]);
  const renamed = fx.milestone('paths');
  assert.deepEqual([renamed.id, renamed.title, renamed.goal], [m2.id, 'Gravel paths', 'By spring']);
  assert.deepEqual([fx.lastHistory().action, fx.lastHistory().actor.kind], ['milestone.update', 'person']);

  const done = fx.milestone('done');
  let before = fx.rows();
  const keyed = await fx.call('PATCH', M, { params: { milestoneId: done.id }, body: { key: 'old', version: done.version } });
  assert.equal(keyed.status, 409);
  assert.equal(keyed.body.code, E.milestoneClosed);
  same(fx, before);
  const titled = await fx.call('PATCH', M, { params: { milestoneId: done.id }, body: { title: 'Old beds', version: done.version } });
  assert.equal(titled.status, 200, JSON.stringify(titled.body));
  assert.deepEqual([fx.milestone('done').title, fx.milestone('done').state], ['Old beds', 'closed']);

  before = fx.rows();
  for (const [name, body, status, code] of [
    ['stale', { title: 'X', version: renamed.version - 1 }, 409, E.conflict],
    ['nothing to change', { version: renamed.version }, 400, E.invalid],
    ['goal not text', { goal: null, version: renamed.version }, 400, E.invalid],
  ]) {
    const answer = await fx.call('PATCH', M, { params: { milestoneId: 'paths' }, body });
    assert.equal(answer.status, status, `${name}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, code, name);
  }
  same(fx, before);
  const missing = await fx.call('PATCH', M, { params: { milestoneId: 'nope' }, body: { title: 'X', version: 1 } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, E.milestoneNotFound);
});

test('close: open slices are named (id, key, title, state); an empty milestone closes for the owner; reopen, park and unpark follow', async () => {
  const fx = boot();
  const before = fx.rows();
  const open = await fx.call('POST', `${M}/close`, { params: { milestoneId: 'm1' }, body: { version: fx.milestone('m1').version } });
  assert.equal(open.status, 409, JSON.stringify(open.body));
  assert.equal(open.body.code, E.milestoneNotDone);
  assert.deepEqual(open.body.details.open, [
    { id: fx.slice('s1').id, key: 's1', title: 'Soil', state: 'planned' },
    { id: fx.slice('s2').id, key: 's2', title: 'Seeds', state: 'ready' },
  ]);
  same(fx, before);

  const empty = fx.milestone('m2');
  const closed = await fx.call('POST', `${M}/close`, { params: { milestoneId: 'm2' }, body: { version: empty.version } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.deepEqual([closed.body.state, fx.milestone('m2').state], ['closed', 'closed']);
  assert.deepEqual([fx.lastHistory().action, fx.lastHistory().actor.kind], ['milestone.close', 'person']);

  const reopened = await fx.call('POST', `${M}/reopen`, { params: { milestoneId: 'm2' }, body: { version: fx.milestone('m2').version } });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.equal(fx.milestone('m2').state, 'open');
  const parked = await fx.call('POST', `${M}/park`, { params: { milestoneId: 'm2' }, body: { version: fx.milestone('m2').version } });
  assert.equal(parked.status, 200, JSON.stringify(parked.body));
  assert.equal(fx.milestone('m2').state, 'parked');
  const unparked = await fx.call('POST', `${M}/unpark`, { params: { milestoneId: 'm2' }, body: { version: fx.milestone('m2').version } });
  assert.equal(unparked.status, 200, JSON.stringify(unparked.body));
  assert.equal(fx.milestone('m2').state, 'open');

  const after = fx.rows();
  for (const step of ['close', 'reopen', 'park', 'unpark']) {
    const stale = await fx.call('POST', `${M}/${step}`, { params: { milestoneId: 'done' }, body: { version: fx.milestone('done').version - 1 } });
    assert.equal(stale.status, 409, step);
    assert.equal(stale.body.code, E.conflict, step);
    const bare = await fx.call('POST', `${M}/${step}`, { params: { milestoneId: 'done' }, body: {} });
    assert.equal(bare.status, 400, step);
    assert.equal(bare.body.code, E.invalid, step);
  }
  same(fx, after);
});

test('add a slice with the milestone\'s version: planned or ready, notes, spec and dependencies; other states, a closed milestone or a stale version are refused', async () => {
  const fx = boot();
  const m2 = fx.milestone('m2');
  const added = await fx.call('POST', `${P}/slices`, {
    body: { milestone: 'm2', key: 't1', title: 'Gravel', notes: 'Pea gravel', specRef: 'docs/paths.md', dependsOn: ['s1'], state: 'ready', milestoneVersion: m2.version },
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const t1 = fx.slice('t1');
  assert.deepEqual([t1.title, t1.state, t1.notes, t1.specRef], ['Gravel', 'ready', 'Pea gravel', 'docs/paths.md']);
  assert.equal(JSON.stringify(t1.dependsOn).includes(fx.slice('s1').id), true, JSON.stringify(t1.dependsOn));
  assert.deepEqual([fx.lastHistory().action, fx.lastHistory().actor.kind], ['slice.add', 'person']);

  const before = fx.rows();
  const version = fx.milestone('m2').version;
  for (const [name, body, status, code] of [
    ['in_progress', { milestone: 'm2', key: 't2', title: 'X', state: 'in_progress', milestoneVersion: version }, 400, E.invalid],
    ['closed milestone', { milestone: 'done', key: 't2', title: 'X', milestoneVersion: fx.milestone('done').version }, 409, E.milestoneClosed],
    ['stale', { milestone: 'm2', key: 't2', title: 'X', milestoneVersion: version - 1 }, 409, E.conflict],
    ['no version', { milestone: 'm2', key: 't2', title: 'X' }, 400, E.invalid],
    ['key taken', { milestone: 'm2', key: 's1', title: 'X', milestoneVersion: version }, 409, E.keyTaken],
    ['dependsOn not a list', { milestone: 'm2', key: 't2', title: 'X', dependsOn: 's1', milestoneVersion: version }, 400, E.invalid],
  ]) {
    const answer = await fx.call('POST', `${P}/slices`, { body });
    assert.equal(answer.status, status, `${name}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, code, name);
  }
  same(fx, before);
});

test('change a slice: title, notes, spec and the state in one write; a drop needs its note and refuses all of it without one', async () => {
  const fx = boot();
  const s1 = fx.slice('s1');
  const changed = await fx.call('PATCH', S, { params: { sliceId: 's1' }, body: { title: 'Loam', notes: 'Two bags', specRef: 'docs/soil.md', state: 'ready', version: s1.version } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const after = fx.slice('s1');
  assert.deepEqual([after.title, after.notes, after.specRef, after.state, after.version], ['Loam', 'Two bags', 'docs/soil.md', 'ready', s1.version + 2]);
  assert.deepEqual([changed.body.state, changed.body.version, changed.body.unchanged], ['ready', s1.version + 2, undefined]);

  // A drop without its note: the title change in the same body is not kept.
  let before = fx.rows();
  const noNote = await fx.call('PATCH', S, { params: { sliceId: 's1' }, body: { title: 'Clay', state: 'dropped', version: after.version } });
  assert.equal(noNote.status, 400, JSON.stringify(noNote.body));
  same(fx, before);
  const dropped = await fx.call('PATCH', S, { params: { sliceId: 's1' }, body: { state: 'dropped', note: 'bought topsoil', version: after.version } });
  assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
  assert.equal(fx.slice('s1').state, 'dropped');
  const back = await fx.call('PATCH', S, { params: { sliceId: 's1' }, body: { state: 'planned', note: 'needed after all', version: fx.slice('s1').version } });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(fx.slice('s1').state, 'planned');

  const same1 = await fx.call('PATCH', S, { params: { sliceId: 's1' }, body: { title: 'Loam', version: fx.slice('s1').version } });
  assert.equal(same1.status, 200);
  assert.equal(same1.body.unchanged, true);

  before = fx.rows();
  const version = fx.slice('s2').version;
  for (const [name, body, status, code] of [
    ['verified', { state: 'verified', version }, 400, E.invalid],
    ['in_progress', { state: 'in_progress', version }, 400, E.invalid],
    ['note alone', { note: 'why', version }, 400, E.invalid],
    ['nothing', { version }, 400, E.invalid],
    ['stale', { title: 'X', version: version - 1 }, 409, E.conflict],
    ['stale state', { state: 'planned', version: version - 1 }, 409, E.conflict],
    ['notes not text', { notes: 3, version }, 400, E.invalid],
  ]) {
    const answer = await fx.call('PATCH', S, { params: { sliceId: 's2' }, body });
    assert.equal(answer.status, status, `${name}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, code, name);
  }
  same(fx, before);
});

test('release a claim: an agent\'s in_progress goes back to ready with the owner\'s note, the claim cleared; the page\'s history row keeps the note; stale or noteless changes nothing', async () => {
  const fx = boot();
  const agent = { kind: 'agent', relayId: SELF, conversationId: 'c-one', calledAs: 'c-one', rights: [], lineage: [] };
  fx.service.setSliceState(agent, 'walnut', 's2', { state: 'in_progress' });
  const held = fx.slice('s2');
  assert.deepEqual([held.state, held.claimed?.conversationId], ['in_progress', 'c-one']);

  let before = fx.rows();
  for (const [name, body, status, code] of [
    ['stale', { state: 'ready', note: 'claim released by the owner', version: held.version - 1 }, 409, E.conflict],
    ['no note', { state: 'ready', version: held.version }, 400, E.noteRequired],
  ]) {
    const answer = await fx.call('PATCH', S, { params: { sliceId: 's2' }, body });
    assert.equal(answer.status, status, `${name}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, code, name);
  }
  same(fx, before);

  const NOTE = 'claim released by the owner: the session went quiet';
  const released = await fx.call('PATCH', S, { params: { sliceId: 's2' }, body: { state: 'ready', note: NOTE, version: held.version } });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const after = fx.slice('s2');
  assert.deepEqual([after.state, after.claimed, after.version], ['ready', null, held.version + 1]);
  const row = fx.lastHistory();
  assert.deepEqual([row.action, row.actor.kind, row.before.state, row.after.state, row.after.note], ['slice.state', 'person', 'in_progress', 'ready', NOTE]);
  const shown = pageHistoryRow(row, SELF);
  assert.deepEqual([shown.who, shown.before.state, shown.after.state, shown.after.note], ['owner', 'in_progress', 'ready', NOTE]);

  // Released already: the same release again is refused (stale), nothing changes.
  before = fx.rows();
  const again = await fx.call('PATCH', S, { params: { sliceId: 's2' }, body: { state: 'ready', note: NOTE, version: held.version } });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, E.conflict);
  same(fx, before);
});

test('remove a link: gone with one history row; removed again or not a number, nothing changes', async () => {
  const fx = boot();
  const removed = await fx.call('DELETE', `${P}/links/:linkId`, { params: { linkId: String(fx.link) } });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(fx.rows().links.length, 0);
  assert.deepEqual([fx.lastHistory().action, fx.lastHistory().actor.kind], ['link.remove', 'person']);
  const before = fx.rows();
  const again = await fx.call('DELETE', `${P}/links/:linkId`, { params: { linkId: String(fx.link) } });
  assert.equal(again.status, 404);
  assert.equal(again.body.code, E.linkNotFound);
  const bad = await fx.call('DELETE', `${P}/links/:linkId`, { params: { linkId: 'x' } });
  assert.equal(bad.status, 400);
  same(fx, before);
});

test('a paired relay\'s agent never closes or renames on the home, but the owner does on the home\'s page: the person\'s close and settings change go through', async () => {
  const fx = boot();
  const closed = await fx.call('POST', `${M}/close`, { params: { milestoneId: 'm2' }, body: { version: fx.milestone('m2').version } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(fx.milestone('m2').state, 'closed');
  assert.deepEqual([fx.lastHistory().action, fx.lastHistory().actor.kind], ['milestone.close', 'person']);
  const renamed = await fx.call('PATCH', P, { body: { version: fx.read().project.version, name: 'Walnut Walk', goal: 'Nuts by the gate' } });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.deepEqual([fx.read().project.name, fx.read().project.goal], ['Walnut Walk', 'Nuts by the gate']);
  // The owner routes are the home's own page: a paired relay's request is not
  // the owner, so the owner writes there (Open there), not through relay B.
  const before = fx.rows();
  const relayed = await fx.call('PATCH', P, { body: { version: fx.read().project.version, name: 'X' }, principal: peerPrincipal(PAIRED) });
  assert.equal(relayed.status, 403);
  assert.equal(relayed.body.code, CODES.forbidden);
  same(fx, before);
});

test('every new route refuses an agent token, a CLI token, a paired relay and a forwarded owner token; nothing changes', async () => {
  const fx = boot();
  const before = fx.rows();
  const calls = [
    ['POST', `${P}/milestones`, {}, { key: 'm9', title: 'X', version: fx.read().project.version }],
    ['PATCH', M, { milestoneId: 'm2' }, { title: 'X', version: fx.milestone('m2').version }],
    ...['close', 'reopen', 'park', 'unpark'].map((step) => ['POST', `${M}/${step}`, { milestoneId: 'm2' }, { version: fx.milestone('m2').version }]),
    ['POST', `${P}/slices`, {}, { milestone: 'm2', key: 'x', title: 'X', milestoneVersion: fx.milestone('m2').version }],
    ['PATCH', S, { sliceId: 's1' }, { title: 'X', version: fx.slice('s1').version }],
    ['DELETE', `${P}/links/:linkId`, { linkId: String(fx.link) }, {}],
  ];
  for (const options of [
    { principal: agentPrincipal('c-one') },
    { principal: CLI_AGENT_PRINCIPAL },
    { principal: peerPrincipal(PAIRED) },
    { headers: { 'x-oar-remote-origin': PAIRED.relayId } },
  ]) {
    for (const [method, path, params, body] of calls) {
      const answer = await fx.call(method, path, { params, body, ...options });
      assert.equal(answer.status, 403, `${method} ${path}`);
      assert.equal(answer.body.code, CODES.forbidden, `${method} ${path}`);
    }
  }
  same(fx, before);
});

test('a local owner route never copies body actor fields: viaRelayId, relayId and kind in the body leave the stored actor this relay\'s plain person', async () => {
  const fx = boot();
  const spoof = { viaRelayId: PAIRED.relayId, relayId: PAIRED.relayId, kind: 'peer', relayName: 'lab-relay', conversationId: 'c-far' };
  const stored = () => {
    const { actor } = fx.lastHistory();
    return { kind: actor.kind, relayId: actor.relayId, via: actor.via ?? null, conversationId: actor.conversationId ?? null };
  };
  const plain = { kind: 'person', relayId: SELF, via: null, conversationId: null };
  const milestoneAdd = await fx.call('POST', `${P}/milestones`, { body: { ...spoof, key: 'm3', title: 'Hedge', version: fx.read().project.version } });
  assert.equal(milestoneAdd.status, 200, JSON.stringify(milestoneAdd.body));
  assert.deepEqual([fx.lastHistory().action, stored()], ['milestone.add', plain]);
  const sliceAdd = await fx.call('POST', `${P}/slices`, { body: { ...spoof, milestone: 'm1', key: 's3', title: 'Water', milestoneVersion: fx.milestone('m1').version } });
  assert.equal(sliceAdd.status, 200, JSON.stringify(sliceAdd.body));
  assert.deepEqual([fx.lastHistory().action, stored()], ['slice.add', plain]);
  const sliceChange = await fx.call('PATCH', S, { params: { sliceId: 's1' }, body: { ...spoof, title: 'Loam', version: fx.slice('s1').version } });
  assert.equal(sliceChange.status, 200, JSON.stringify(sliceChange.body));
  assert.deepEqual([fx.lastHistory().action, stored()], ['slice.update', plain]);
});

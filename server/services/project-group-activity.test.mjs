import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { GROUP_LINKS_TABLE } from '../migrations/0068-project-group-links.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { PROJECT_ERRORS, ProjectError } from './project-service.mjs';
import { createProjectParts } from './project-tool.mjs';
import { historyWho } from './project-group-system.mjs';
import { createGroupLinkSender } from './project-group-links.mjs';
import { PROJECT_ACTIVITY_ACTION, cleanActivity, createProjectActivityGather, createProjectActivityHandlers } from './project-activity.mjs';
import { ACTIVITY_GROUPS_MAX, createHomeGroupView, olderGroupsNote, readActivityGroups } from './project-group-activity.mjs';

// The groups in a project's activity call: the home sends a level-5 relay
// the groups attached there, the relay heals its mirror and answers their
// sessions; a relay below 5 gets the call as before.

const AT = '2026-12-18T08:00:00.000Z';
const SELF = 'relay-g-instance';
const HOME = 'relay-h-instance';
const OTHER_HOME = 'relay-k-instance';
const PROJECT = 'prj_home0001';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

/** The group's relay: its groups, its sessions, and the activity handler. */
function groupRelay() {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: quiet });
  const handle = createProjectActivityHandlers({ parts, logger: quiet })[PROJECT_ACTIVITY_ACTION];
  const call = (args, relayId = HOME) => handle({ relayId, body: { args: { projectId: PROJECT, homeRelayId: relayId, ...args } } });
  const group = (id, name = id) => db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)`).run(id, name, AT, AT);
  const session = (id, groupId, ref = null) => {
    db.prepare(`INSERT INTO conversations (id, title, group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, id, groupId, AT, AT);
    if (ref) db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), id);
  };
  const rows = () => db.prepare(`SELECT home_relay_id, group_id, attached, home_seq FROM ${GROUP_LINKS_TABLE} ORDER BY home_relay_id, group_id`).all()
    .map((row) => [row.home_relay_id, row.group_id, row.attached, row.home_seq]);
  const mirror = parts.groupLinks().mirror();
  return { db, parts, call, group, session, rows, mirror };
}

const heal = (groups, seq, extra = {}) => ({ groups, seq, projectKey: 'alpha', projectName: 'Alpha', ...extra });

test('the group part of the call: absent is the old call; a malformed one is refused', () => {
  assert.equal(readActivityGroups({ projectId: PROJECT }), null);
  assert.deepEqual(readActivityGroups({ groups: [' grp_1 ', 'grp_1', 'grp_2'], seq: 4, projectKey: 'alpha' }), { groups: ['grp_1', 'grp_2'], seq: 4, projectKey: 'alpha', projectName: '' });
  const refused = [
    { groups: 'grp_1', seq: 4 },
    { groups: [''], seq: 4 },
    { groups: [7], seq: 4 },
    { groups: ['g'.repeat(201)], seq: 4 },
    { groups: Array.from({ length: ACTIVITY_GROUPS_MAX + 1 }, (_, i) => `grp_${i}`), seq: 4 },
    { groups: [] },
    { groups: [], seq: 0 },
    { groups: [], seq: '4' },
  ];
  for (const args of refused) assert.throws(() => readActivityGroups(args), code(PROJECT_ERRORS.invalid), JSON.stringify(args).slice(0, 60));
});

test('a call with groups: the named groups\' sessions with their names; a group not here is answered missing and stored nowhere', async () => {
  const r = groupRelay();
  r.group('grp_beds', 'Raised beds');
  r.session('conv-bed', 'grp_beds');
  r.session('conv-ref', null, { homeRelayId: HOME, projectId: PROJECT, setAt: AT });
  r.session('conv-elsewhere', 'grp_beds', { homeRelayId: HOME, projectId: 'prj_other001', setAt: AT });
  const body = await r.call(heal(['grp_beds', 'grp_gone'], 3));
  assert.deepEqual(body.sessions.map((row) => [row.id, row.via ?? null, row.groupId ?? null]), [['conv-ref', null, null], ['conv-bed', 'group', 'grp_beds']]);
  assert.deepEqual(Object.keys(body.sessions[0]).sort(), ['id', 'lastActivityAt', 'sliceId', 'title', 'working'], 'a ref\'d row is as before');
  assert.deepEqual(body.groupNames, { grp_beds: 'Raised beds' });
  assert.deepEqual(body.missingGroups, ['grp_gone']);
  assert.equal(body.groupsUnknown, undefined);
  assert.deepEqual(r.rows(), [[HOME, 'grp_beds', 1, 3]]);
  assert.equal(r.mirror.read(HOME, PROJECT, 'grp_beds').project_name, 'Alpha');
});

test('the heal: under the seq rule, on the caller\'s rows only; a lost attach is healed, a dropped row comes back', async () => {
  const r = groupRelay();
  for (const id of ['grp_a', 'grp_b', 'grp_c']) r.group(id);
  // A notice the home sent was lost: no row. The next call heals it.
  await r.call(heal(['grp_a', 'grp_b'], 5));
  assert.deepEqual(r.rows(), [[HOME, 'grp_a', 1, 5], [HOME, 'grp_b', 1, 5]]);
  // Another home's row of a group the call does not name is never touched.
  r.mirror.apply(OTHER_HOME, { projectId: PROJECT, groupId: 'grp_b', attached: false, seq: 2 });
  // An older call (seq 4) changes no row it is older than; a missing row counts as seq 0.
  await r.call(heal(['grp_c'], 4));
  assert.deepEqual(r.rows(), [[HOME, 'grp_a', 1, 5], [HOME, 'grp_b', 1, 5], [HOME, 'grp_c', 1, 4], [OTHER_HOME, 'grp_b', 0, 2]]);
  // A newer one: grp_b no longer named is detached, grp_c made.
  await r.call(heal(['grp_a', 'grp_c'], 8));
  assert.deepEqual(r.rows(), [[HOME, 'grp_a', 1, 8], [HOME, 'grp_b', 0, 8], [HOME, 'grp_c', 1, 8], [OTHER_HOME, 'grp_b', 0, 2]]);
  // A detach notice newer than the call is kept.
  r.mirror.apply(HOME, { projectId: PROJECT, groupId: 'grp_c', attached: false, seq: 10 });
  await r.call(heal(['grp_a', 'grp_c'], 9));
  assert.equal(r.mirror.read(HOME, PROJECT, 'grp_c').attached, 0);
  // None attached any more.
  await r.call(heal([], 11));
  assert.deepEqual(r.rows().filter((row) => row[0] === HOME).map((row) => row[2]), [0, 0, 0]);
  // The row dropped (30 days unpaired) and the home paired again: back.
  r.db.prepare(`DELETE FROM ${GROUP_LINKS_TABLE} WHERE home_relay_id = ?`).run(HOME);
  await r.call(heal(['grp_a'], 12));
  assert.deepEqual(r.rows().filter((row) => row[0] === HOME), [[HOME, 'grp_a', 1, 12]]);
});

test('with the group table unreadable: groupsUnknown, no missing groups, no row changed', async () => {
  const r = groupRelay();
  r.group('grp_a');
  await r.call(heal(['grp_a'], 3));
  r.db.exec('DROP TABLE conversation_groups');
  const body = await r.call(heal(['grp_b'], 9));
  assert.equal(body.groupsUnknown, true);
  assert.equal(body.missingGroups, undefined);
  assert.deepEqual(r.rows(), [[HOME, 'grp_a', 1, 3]]);
  // On the home side a groupsUnknown answer carries no missing groups, whatever it says.
  assert.deepEqual(cleanActivity({ groupsUnknown: true, missingGroups: ['grp_a'] }), { sessions: [], cards: [], groupsUnknown: true });
});

test('a call without groups (an older home): the answer as before, the mirror untouched', async () => {
  const r = groupRelay();
  r.group('grp_a');
  r.session('conv-a', 'grp_a');
  r.mirror.apply(HOME, { projectId: PROJECT, groupId: 'grp_a', attached: true, seq: 2 });
  const body = await r.call({});
  assert.deepEqual(Object.keys(body).filter((key) => key !== 'usage').sort(), ['cards', 'projectId', 'sessions']);
  assert.deepEqual(body.sessions, []);
  assert.deepEqual(r.rows(), [[HOME, 'grp_a', 1, 2]]);
});

// ─── The home side ───────────────────────────────────────────────────────────

function homeRelay({ relays, answer }) {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => HOME, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  const project = service.readProject('alpha').project;
  const view = createHomeGroupView({ database: () => db, service: () => service, logger: quiet });
  const calls = [];
  const client = {
    async request(relay, method, path, options) {
      calls.push({ relay: relay.id, path, args: options.body.args });
      return answer(relay, options.body.args);
    },
  };
  const clock = { now: Date.parse(AT) };
  const gather = createProjectActivityGather({ registry: { list: () => relays }, client, selfRelayId: () => HOME, groupLinks: view, now: () => clock.now });
  return { db, service, project, view, calls, gather, clock };
}

const relayAt = (id, relayId, projectsLevel) => ({ id, relayId, name: `${id}-name`, lastStatus: 'online', projectsLevel });

test('a level-5 relay is sent its attached groups, the seq and the project; none attached is []; group sessions are kept with their names', async () => {
  const five = relayAt('r-five', 'instance-five', 5);
  const bare = relayAt('r-bare', 'instance-bare', 5);
  const h = homeRelay({
    relays: [five, bare],
    answer: (relay) => ({ sessions: [{ id: 'c-g', title: 'G', via: 'group', groupId: 'grp_1', working: true }], cards: [], groupNames: { grp_1: 'Beds' } }),
  });
  h.service.attachGroup(owner, 'alpha', { relayId: 'instance-five', groupId: 'grp_1' });
  const seq = h.service.readHistory('alpha', { limit: 1 }).entries.at(-1).seq;
  const rows = await h.gather.gather(h.project.id, { ask: true });
  const by = Object.fromEntries(h.calls.map((call) => [call.relay, call.args]));
  assert.deepEqual(by['r-five'], { projectId: h.project.id, homeRelayId: HOME, groups: ['grp_1'], seq, projectKey: 'alpha', projectName: 'Alpha' });
  assert.deepEqual(by['r-bare'], { projectId: h.project.id, homeRelayId: HOME, groups: [], seq, projectKey: 'alpha', projectName: 'Alpha' });
  const kept = rows.find((row) => row.id === 'r-five');
  assert.deepEqual(kept.sessions, [{ id: 'c-g', title: 'G', sliceId: null, working: true, lastActivityAt: null, via: 'group', groupId: 'grp_1' }]);
  assert.deepEqual(kept.groupNames, { grp_1: 'Beds' });
  assert.equal(kept.note, undefined);
});

test('a relay below level 5 gets the old call unchanged and never a group_link; the home notes it when it has groups there', async () => {
  const four = relayAt('r-four', 'instance-four', 4);
  const plain = relayAt('r-plain', 'instance-plain', 4);
  const h = homeRelay({ relays: [four, plain], answer: () => ({ sessions: [], cards: [] }) });
  h.service.attachGroup(owner, 'alpha', { relayId: 'instance-four', groupId: 'grp_1' });
  const rows = await h.gather.gather(h.project.id, { ask: true });
  for (const call of h.calls) assert.deepEqual(call.args, { projectId: h.project.id, homeRelayId: HOME }, call.relay);
  const by = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.equal(by['r-four'].note, olderGroupsNote('r-four-name'));
  assert.equal(by['r-four'].note, 'r-four-name runs an older OAR: its group sessions are not shown');
  assert.equal(by['r-plain'].note, undefined, 'no groups there: no note');
  // A live refresh keeps the note.
  const [again] = await h.gather.gather(h.project.id);
  assert.equal(again.note, by['r-four'].note);
  // The group-link sender drops a notice to it without a call.
  const sent = [];
  const sender = createGroupLinkSender({ registry: { list: () => [four], get: () => four }, client: { request: async (...args) => { sent.push(args); return {}; } }, logger: quiet });
  const result = await sender.send('instance-four', { projectId: h.project.id, groupId: 'grp_1', attached: true, seq: 3 });
  assert.equal(result.outcome, 'dropped');
  assert.equal(result.reason, 'too_old');
  assert.deepEqual(sent, []);
});

test('missing groups are detached on the home through the system method, those named to that relay only; groupsUnknown detaches nothing', async () => {
  const five = relayAt('r-five', 'instance-five', 5);
  let answer = () => ({ sessions: [], cards: [], missingGroups: ['grp_1', 'grp_never_named'] });
  const h = homeRelay({ relays: [five], answer: () => answer() });
  h.service.attachGroup(owner, 'alpha', { relayId: 'instance-five', groupId: 'grp_1' });
  h.service.attachGroup(owner, 'alpha', { relayId: 'instance-five', groupId: 'grp_2' });
  h.service.attachGroup(owner, 'alpha', { relayId: 'instance-other', groupId: 'grp_never_named' });
  const groups = () => h.db.prepare('SELECT relay_id, group_id FROM project_groups WHERE project_id = ? ORDER BY relay_id, group_id').all(h.project.id).map((row) => [row.relay_id, row.group_id]);
  // The relay could not read its groups: nothing changes.
  answer = () => ({ sessions: [], cards: [], groupsUnknown: true, missingGroups: ['grp_1'] });
  await h.gather.gather(h.project.id, { ask: true });
  assert.equal(groups().length, 3);
  // It answers grp_1 missing, and a group of another relay it was never sent.
  answer = () => ({ sessions: [], cards: [], missingGroups: ['grp_1', 'grp_never_named'] });
  h.clock.now += 30_000;
  const [row] = await h.gather.gather(h.project.id, { ask: true });
  assert.equal(h.calls.length, 2);
  assert.equal(row.missingGroups, undefined, 'not kept in the answer');
  assert.deepEqual(groups(), [['instance-five', 'grp_2'], ['instance-other', 'grp_never_named']]);
  const last = h.service.readHistory('alpha', { limit: 1 }).entries.at(-1);
  assert.deepEqual([last.action, last.actor.kind, last.actor.relayId, last.actor.reason], ['group.detach', 'relay', 'instance-five', 'group_missing']);
  assert.equal(historyWho(last.actor, HOME), 'relay "r-five-name" (group missing)');
});

test('the home\'s view: the project\'s seq, key, name and groups per relay; none for a project not kept here', () => {
  const h = homeRelay({ relays: [], answer: () => ({}) });
  h.service.attachGroup(owner, 'alpha', { relayId: 'instance-five', groupId: 'grp_1' });
  h.service.attachGroup(owner, 'alpha', { relayId: HOME, groupId: 'grp_local' });
  const view = h.view.of(h.project.id);
  assert.equal(view.seq, h.service.readHistory('alpha', { limit: 1 }).entries.at(-1).seq);
  assert.deepEqual([view.projectKey, view.projectName], ['alpha', 'Alpha']);
  assert.deepEqual(Object.fromEntries(view.byRelay), { 'instance-five': ['grp_1'], [HOME]: ['grp_local'] });
  assert.equal(h.view.of('prj_unknown1'), null);
  assert.equal(createHomeGroupView({ database: () => null }).of(h.project.id), null);
  assert.equal(REMOTE_RELAY_PROJECT_PEER_PATHS[PROJECT_ACTIVITY_ACTION], '/api/remote-projects/activity');
});

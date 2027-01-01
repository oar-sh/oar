import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PipelineError, createPipelineService } from './pipeline-service.mjs';
import { PIPELINE_ORG_ERRORS } from './pipeline-organizer.mjs';
import { createPipelineOrgCard } from './pipeline-org-agents.mjs';

// Agents' tags and groups (migration 0090): what an agent may change, what
// stays the owner's, and the owner's Undo and OK on the Inbox notices.

const OWNER = { kind: 'person' };
const AGENT = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1' };
const OTHER = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-2' };
const QUIET = { warn() {}, log() {} };
const text = (key) => ['---', `pipeline: ${key}`, 'version: 1', 'outputs: []', '---', ''].join('\n');

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { at: Date.parse('2026-12-01T08:00:00.000Z') };
  let serial = 0;
  const service = createPipelineService({
    db,
    selfRelayId: 'relay-a',
    now: () => (clock.at += 1000),
    randomId: (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`,
    logger: QUIET,
  });
  for (const key of ['demo-sync', 'demo-report']) service.create(OWNER, { text: text(key), state: 'active' });
  const org = service.organizer;
  const of = (key) => service.list().find((entry) => entry.key === key).org;
  const groupName = (key) => service.organizerOverview().groups.find((g) => g.id === of(key).group)?.name ?? null;
  return { db, service, org, of, groupName, clock };
}

function refused(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PipelineError, `expected a PipelineError, got ${error?.stack || error}`);
    assert.equal(error.code, code, error.message);
    return error;
  }
  return assert.fail(`expected ${code}`);
}

test('agents organize only with the owner\'s switch on; the switch and the answers are the owner\'s', () => {
  const { service, org } = setup();
  assert.equal(org.agentsMayOrganize(), false);
  refused(() => service.organizeAsAgent(AGENT, { createGroup: 'Reports' }), PIPELINE_ORG_ERRORS.agentsOff);
  refused(() => org.setAgentsMayOrganize(AGENT, true), PIPELINE_ORG_ERRORS.ownerOnly);
  refused(() => service.organizeAsAgent(OWNER, { createGroup: 'Reports' }), PIPELINE_ORG_ERRORS.ownerOnly);
  refused(() => service.organizeAsAgent({ kind: 'peer', relayId: 'relay-b' }, { createGroup: 'Reports' }), PIPELINE_ORG_ERRORS.ownerOnly);
  org.setAgentsMayOrganize(OWNER, true);
  assert.equal(service.organizerOverview().agentsMayOrganize, true);
  const { changes } = service.organizeAsAgent(AGENT, { createGroup: 'Reports' });
  assert.deepEqual(changes.map((c) => c.kind), ['create_group']);
  refused(() => org.answerAgentChange(AGENT, org.agentNotices()[0].id, 'undo'), PIPELINE_ORG_ERRORS.ownerOnly);
});

test('an agent tags, makes, renames and fills its groups; an owner\'s group it fills but never renames; pins and the pause stay', () => {
  const { service, org, of, groupName } = setup();
  org.setAgentsMayOrganize(OWNER, true);
  service.organize(OWNER, 'demo-report', { pinned: true });
  const owners = service.organizeGroups(OWNER, { create: { name: 'Mine' } }).groupId;
  service.organizeAsAgent(AGENT, { createGroup: 'Reports', move: { pipeline: 'demo-sync', group: 'Reports' }, tags: { 'demo-sync': ['nightly'] } });
  assert.deepEqual([of('demo-sync').tags, of('demo-sync').agentTags, groupName('demo-sync')], [['nightly'], ['nightly'], 'Reports']);
  service.organizeAsAgent(AGENT, { renameGroup: { group: 'Reports', name: 'Weekly' }, move: { pipeline: 'demo-report', group: owners } });
  assert.deepEqual([groupName('demo-sync'), groupName('demo-report')], ['Weekly', 'Mine']);
  refused(() => service.organizeAsAgent(AGENT, { renameGroup: { group: 'Mine', name: 'Taken' } }), PIPELINE_ORG_ERRORS.ownerGroup);
  assert.equal(service.organizerOverview().groups.find((g) => g.id === owners).name, 'Mine');
  // Whatever else the body holds, an agent's call sets no pin, Quick switch or pause.
  service.organizeAsAgent(AGENT, { tags: { 'demo-report': ['ops'] }, pinned: false, quick: { add: { pipelineId: 'demo-report', kind: 'run' } }, paused: true });
  const report = service.list().find((entry) => entry.key === 'demo-report');
  assert.deepEqual([report.org.pinned, report.paused, service.organizerOverview().quick], [0, false, []]);
  // The owner's own edit of the tags takes the agent's mark off.
  service.organize(OWNER, 'demo-sync', { tags: ['nightly'] });
  assert.equal(of('demo-sync').agentTags, undefined);
});

test('Undo puts back all changes of a notice, newest first; OK keeps them as the owner\'s; a notice is a session\'s changes within 10 minutes', () => {
  const { service, org, of, groupName, clock } = setup();
  org.setAgentsMayOrganize(OWNER, true);
  service.organize(OWNER, 'demo-sync', { tags: ['keep'] });
  service.organizeAsAgent(AGENT, { createGroup: 'Reports', move: { pipeline: 'demo-sync', group: 'Reports' }, tags: { 'demo-sync': ['nightly'] } });
  service.organizeAsAgent(AGENT, { renameGroup: { group: 'Reports', name: 'Weekly' }, tags: { 'demo-sync': ['nightly', 'ops'] } });
  service.organizeAsAgent(OTHER, { tags: { 'demo-report': ['ops'] } });
  clock.at += 11 * 60_000;
  service.organizeAsAgent(AGENT, { tags: { 'demo-report': ['ops', 'late'] } });
  const notices = org.agentNotices();
  assert.deepEqual(notices.map((n) => [n.conversationId, n.changes.map((c) => c.kind)]), [
    ['conv-1', ['tags']],
    ['conv-2', ['tags']],
    ['conv-1', ['create_group', 'move', 'tags', 'rename_group', 'tags']],
  ]);
  const first = notices[2];
  assert.deepEqual(org.answerAgentChange(OWNER, first.changes[3].id, 'undo'), { ok: true, undone: 5, skipped: 0 });
  assert.deepEqual([of('demo-sync').tags, groupName('demo-sync'), service.organizerOverview().groups], [['keep'], null, []]);
  refused(() => org.answerAgentChange(OWNER, first.id, 'ok'), PIPELINE_ORG_ERRORS.stale);
  refused(() => org.answerAgentChange(OWNER, notices[1].id, 'maybe'), PIPELINE_ORG_ERRORS.invalid);
  assert.deepEqual(org.answerAgentChange(OWNER, notices[1].id, 'ok'), { ok: true, seen: 1 });
  assert.deepEqual([of('demo-report').tags.sort(), of('demo-report').agentTags], [['late', 'ops'], ['late']]);
  assert.equal(org.agentNotices().length, 1);
});

test('the owner\'s rename or OK makes an agent\'s group the owner\'s: an agent rename is refused then', () => {
  const { service, org } = setup();
  org.setAgentsMayOrganize(OWNER, true);
  service.organizeAsAgent(AGENT, { createGroup: 'Reports' });
  service.organizeAsAgent(AGENT, { createGroup: 'Assets' });
  const id = (name) => service.organizerOverview().groups.find((g) => g.name === name).id;
  service.organizeGroups(OWNER, { rename: { id: id('Reports'), name: 'Weekly' } });
  refused(() => service.organizeAsAgent(AGENT, { renameGroup: { group: 'Weekly', name: 'Taken' } }), PIPELINE_ORG_ERRORS.ownerGroup);
  const [notice] = org.agentNotices();
  org.answerAgentChange(OWNER, notice.id, 'ok', notice.changes.at(-1).id);
  refused(() => service.organizeAsAgent(AGENT, { renameGroup: { group: 'Assets', name: 'Taken' } }), PIPELINE_ORG_ERRORS.ownerGroup);
  assert.deepEqual(service.organizerOverview().groups.map((g) => [g.name, g.byAgent ?? false]), [['Weekly', false], ['Assets', false]]);
});

test('Undo and OK stop at the card\'s newest change; a later change of the session stays open for a later card', () => {
  const { service, org, of, db } = setup();
  org.setAgentsMayOrganize(OWNER, true);
  const card = () => createPipelineOrgCard({ parts: { service: () => service } }).items();
  service.organizeAsAgent(AGENT, { tags: { 'demo-sync': ['nightly'] } });
  const [drawn] = card();
  service.organizeAsAgent(AGENT, { tags: { 'demo-report': ['ops'] } });
  assert.deepEqual(org.answerAgentChange(OWNER, drawn.id, 'undo', drawn.lastChangeId), { ok: true, undone: 1, skipped: 0 });
  assert.deepEqual([of('demo-sync').tags, of('demo-report').tags], [[], ['ops']]);
  const [later] = card();
  assert.notEqual(later.id, drawn.id);
  assert.deepEqual(later.lines, ['demo-report: +ops']);
  service.organizeAsAgent(AGENT, { tags: { 'demo-sync': ['late'] } });
  assert.deepEqual(org.answerAgentChange(OWNER, later.id, 'ok', later.lastChangeId), { ok: true, seen: 1 });
  assert.deepEqual([of('demo-report').agentTags, of('demo-sync').agentTags], [undefined, ['late']]);
  assert.deepEqual(card().map((item) => item.lines), [['demo-sync: +late']]);
  refused(() => org.answerAgentChange(OWNER, card()[0].id, 'ok', later.lastChangeId), PIPELINE_ORG_ERRORS.stale);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM pipeline_org_agent_changes WHERE notice_state = 'open'`).get().n, 1);
});

test('Undo leaves what the owner or a later change touched since, and says how many it left', () => {
  const { service, org, of, groupName } = setup();
  org.setAgentsMayOrganize(OWNER, true);
  const owners = service.organizeGroups(OWNER, { create: { name: 'Mine' } }).groupId;
  service.organizeAsAgent(AGENT, { createGroup: 'Reports', move: { pipeline: 'demo-sync', group: 'Reports' }, tags: { 'demo-sync': ['nightly'], 'demo-report': ['ops'] } });
  service.organizeAsAgent(AGENT, { renameGroup: { group: 'Reports', name: 'Weekly' } });
  const weekly = service.organizerOverview().groups.find((g) => g.name === 'Weekly').id;
  // The owner retags demo-sync, moves it into their own group and renames the agent's group.
  service.organize(OWNER, 'demo-sync', { tags: ['nightly', 'mine'], groupId: owners });
  service.organizeGroups(OWNER, { rename: { id: weekly, name: 'Kept' } });
  const [notice] = org.agentNotices();
  assert.deepEqual(org.answerAgentChange(OWNER, notice.id, 'undo', notice.changes.at(-1).id), { ok: true, undone: 1, skipped: 4 });
  assert.deepEqual([of('demo-sync').tags, groupName('demo-sync'), of('demo-report').tags], [['mine', 'nightly'], 'Mine', []]);
  assert.deepEqual(service.organizerOverview().groups.map((g) => g.name), ['Mine', 'Kept']);
  assert.equal(org.agentNotices().length, 0);
});

test('Undo leaves an agent\'s group that holds the owner\'s sub-group or pipeline, or a later move, once its own moves are back out', () => {
  const { service, org, of, groupName } = setup();
  org.setAgentsMayOrganize(OWNER, true);
  const card = () => createPipelineOrgCard({ parts: { service: () => service } }).items();
  const id = (name) => service.organizerOverview().groups.find((g) => g.name === name).id;
  const undo = (item) => org.answerAgentChange(OWNER, item.id, 'undo', item.lastChangeId);
  // The owner makes a sub-group inside the agent's group.
  service.organizeAsAgent(AGENT, { createGroup: 'Reports', move: { pipeline: 'demo-sync', group: 'Reports' } });
  service.organizeGroups(OWNER, { create: { name: 'Owned', parentId: id('Reports') } });
  assert.deepEqual(undo(card()[0]), { ok: true, undone: 1, skipped: 1 });
  assert.deepEqual([groupName('demo-sync'), service.organizerOverview().groups.map((g) => g.name)], [null, ['Reports', 'Owned']]);
  // The owner moves a pipeline of their own into it.
  service.organizeAsAgent(OTHER, { createGroup: 'Assets' });
  service.organize(OWNER, 'demo-report', { groupId: id('Assets') });
  assert.deepEqual(undo(card()[0]), { ok: true, undone: 0, skipped: 1 });
  assert.equal(groupName('demo-report'), 'Assets');
  // The same session moves a pipeline into it after the card was drawn: that move stays open.
  service.organize(OWNER, 'demo-report', { groupId: null });
  service.organizeAsAgent(OTHER, { createGroup: 'Later' });
  const [drawn] = card();
  service.organizeAsAgent(OTHER, { move: { pipeline: 'demo-sync', group: 'Later' } });
  assert.deepEqual(undo(drawn), { ok: true, undone: 0, skipped: 1 });
  assert.deepEqual([groupName('demo-sync'), card().map((item) => item.lines)], ['Later', [['demo-sync → "Later"']]]);
  assert.equal(of('demo-sync').group, id('Later'));
});

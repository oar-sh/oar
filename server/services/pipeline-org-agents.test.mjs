import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PipelineError, createPipelineService } from './pipeline-service.mjs';
import { PIPELINE_ORG_ERRORS } from './pipeline-organizer.mjs';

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
  assert.deepEqual(org.answerAgentChange(OWNER, first.changes[3].id, 'undo'), { ok: true, undone: 5 });
  assert.deepEqual([of('demo-sync').tags, groupName('demo-sync'), service.organizerOverview().groups], [['keep'], null, []]);
  refused(() => org.answerAgentChange(OWNER, first.id, 'ok'), PIPELINE_ORG_ERRORS.stale);
  refused(() => org.answerAgentChange(OWNER, notices[1].id, 'maybe'), PIPELINE_ORG_ERRORS.invalid);
  assert.deepEqual(org.answerAgentChange(OWNER, notices[1].id, 'ok'), { ok: true, seen: 1 });
  assert.deepEqual([of('demo-report').tags.sort(), of('demo-report').agentTags], [['late', 'ops'], ['late']]);
  assert.equal(org.agentNotices().length, 1);
});

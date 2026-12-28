import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PIPELINE_ORG_QUICK_TABLE, PIPELINE_ORG_TAGS_TABLE, PIPELINE_OWNER_PAUSE_TABLE } from '../migrations/0088-pipeline-organizer.mjs';
import { PIPELINE_ERRORS, PipelineError, createPipelineService } from './pipeline-service.mjs';
import { PIPELINE_ORG_ERRORS, PIPELINE_ORG_LIMITS, attentionOf, normalizeTag } from './pipeline-organizer.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createRelayScheduleService } from './relay-schedule-service.mjs';

// The pipeline organizer (pins, tags, Quick switches, sort) and the owner's
// pause switch, through the pipeline service on an in-memory database.

const OWNER = { kind: 'person' };
const AGENT = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1' };
const PEER = { kind: 'peer', relayId: 'relay-b', conversationId: 'conv-2' };
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');

const text = (key, { switches = ['window'], paused = false, calls = [] } = {}) => lines(
  '---',
  `pipeline: ${key}`,
  `title: ${key.toUpperCase()}`,
  'version: 1',
  ...(paused ? ['run: { paused: true }'] : []),
  ...(switches.length ? ['controls:', ...switches.flatMap((name) => [`  ${name}:`, '    type: switch'])] : []),
  'outputs: []',
  ...(calls.length ? ['segments:', ...calls.map((called) => `  call_${called}: { type: pipeline, pipeline: ${called} }`)] : []),
  '---',
  '',
);

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  let serial = 0;
  const changes = [];
  const service = createPipelineService({
    db,
    selfRelayId: 'relay-a',
    now: () => (clock += 1000),
    randomId: (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`,
    onChange: (change) => changes.push(change),
    logger: QUIET,
  });
  const make = (key, options) => service.create(OWNER, { text: text(key, options), state: 'active' }).pipelineId;
  return { db, service, changes, make };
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

/** What an organizer write must never touch. */
function untouched(db) {
  return JSON.stringify({
    pipelines: db.prepare('SELECT id, key, version, updated_at, text_md, paused, mirror_json FROM pipelines ORDER BY id').all(),
    revisions: db.prepare('SELECT COUNT(*) AS n FROM pipeline_revisions').get().n,
    access: db.prepare('SELECT * FROM pipeline_agent_access ORDER BY pipeline_id').all(),
    controls: db.prepare('SELECT * FROM pipeline_control_values ORDER BY pipeline_id').all(),
  });
}

const orgOf = (service, key) => service.list().find((entry) => entry.key === key).org;

// -- tags -----------------------------------------------------------------------

test('tags: normalised, de-duplicated, replaced as a whole; the chips count them', () => {
  const { service, make } = setup();
  make('alpha');
  make('beta');
  assert.equal(normalizeTag('  Night  Build '), 'night-build');
  assert.equal(normalizeTag('Ünïcode.v2_x'), 'ünïcode.v2_x');
  assert.equal(normalizeTag('   '), '');
  assert.equal(normalizeTag('a/b'), null);
  const set = service.organize(OWNER, 'alpha', { tags: ['Nightly', ' nightly ', 'Asset Pipeline', ''] });
  assert.deepEqual(set.tags, ['asset-pipeline', 'nightly']);
  service.organize(OWNER, 'beta', { tags: ['nightly'] });
  assert.deepEqual(service.organizerOverview().tagCounts, { 'asset-pipeline': 1, nightly: 2 });
  service.organize(OWNER, 'alpha', { tags: ['other'] });
  assert.deepEqual(orgOf(service, 'alpha').tags, ['other']);
  // A tag no pipeline uses any more is gone.
  assert.deepEqual(service.organizerOverview().tagCounts, { nightly: 1, other: 1 });
  assert.deepEqual(service.organizer.tagsOf(service.read('alpha').id), ['other']);
  refused(() => service.organize(OWNER, 'alpha', { tags: ['a/b'] }), PIPELINE_ORG_ERRORS.invalid);
  refused(() => service.organize(OWNER, 'alpha', { tags: 'nightly' }), PIPELINE_ORG_ERRORS.invalid);
});

test('limits: 24 characters, 8 tags a pipeline, 100 tags a relay, 50 pins, 24 Quick switches; over one nothing is written', () => {
  const { db, service, make } = setup();
  make('alpha');
  const tag24 = 'x'.repeat(PIPELINE_ORG_LIMITS.tagLength);
  assert.deepEqual(service.organize(OWNER, 'alpha', { tags: [tag24] }).tags, [tag24]);
  const long = refused(() => service.organize(OWNER, 'alpha', { tags: [`${tag24}y`] }), PIPELINE_ORG_ERRORS.limit);
  assert.equal(long.details.limit, 'tagLength');
  const eight = Array.from({ length: 8 }, (_, i) => `t${i}`);
  assert.equal(service.organize(OWNER, 'alpha', { tags: eight }).tags.length, 8);
  assert.equal(refused(() => service.organize(OWNER, 'alpha', { tags: [...eight, 't8'] }), PIPELINE_ORG_ERRORS.limit).details.limit, 'tagsPerPipeline');
  assert.equal(orgOf(service, 'alpha').tags.length, 8, 'the refused write left the tags');

  // 100 distinct tags on this relay: 12 pipelines × 8 + 4 = 100, the 101st is refused.
  service.organize(OWNER, 'alpha', { tags: [] });
  for (let i = 0; i < 12; i += 1) {
    make(`p${i}`);
    service.organize(OWNER, `p${i}`, { tags: Array.from({ length: 8 }, (_, j) => `r${i}-${j}`) });
  }
  service.organize(OWNER, 'alpha', { tags: ['a1', 'a2', 'a3', 'a4'] });
  assert.equal(Object.keys(service.organizerOverview().tagCounts).length, 100);
  assert.equal(refused(() => service.organize(OWNER, 'alpha', { tags: ['a1', 'a2', 'a3', 'a4', 'a5'] }), PIPELINE_ORG_ERRORS.limit).details.limit, 'tagsPerRelay');
  // Swapping one tag for another stays at 100.
  assert.deepEqual(service.organize(OWNER, 'alpha', { tags: ['a1', 'a2', 'a3', 'a5'] }).tags, ['a1', 'a2', 'a3', 'a5']);

  // 50 pins.
  for (let i = 0; i < 50; i += 1) {
    make(`pin${i}`);
    service.organize(OWNER, `pin${i}`, { pinned: true });
  }
  assert.equal(refused(() => service.organize(OWNER, 'alpha', { pinned: true }), PIPELINE_ORG_ERRORS.limit).details.limit, 'pins');
  assert.equal(orgOf(service, 'alpha').pinned, null);

  // 24 Quick switches.
  for (let i = 0; i < 24; i += 1) service.organizeQuick(OWNER, { add: { pipelineId: `pin${i}`, kind: 'pause' } });
  assert.equal(refused(() => service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'pause' } }), PIPELINE_ORG_ERRORS.limit).details.limit, 'quick');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_ORG_QUICK_TABLE}`).get().n, 24);
});

// -- pins and order ----------------------------------------------------------------

test('pins: a new pin goes last, unpinning keeps the others dense; order takes only the whole list', () => {
  const { db, service, make } = setup();
  const [a, b, c] = ['alpha', 'beta', 'gamma'].map((key) => make(key));
  for (const key of ['gamma', 'alpha', 'beta']) service.organize(OWNER, key, { pinned: true });
  assert.deepEqual([orgOf(service, 'gamma').pinned, orgOf(service, 'alpha').pinned, orgOf(service, 'beta').pinned], [0, 1, 2]);
  service.organize(OWNER, 'gamma', { pinned: false });
  assert.deepEqual(db.prepare('SELECT pipeline_id, position FROM pipeline_org_pins ORDER BY position').all(), [{ pipeline_id: a, position: 0 }, { pipeline_id: b, position: 1 }]);
  service.organize(OWNER, 'gamma', { pinned: true });
  const order = service.organizeOrder(OWNER, { pins: [c, b, a] });
  assert.equal(order.ok, true);
  assert.deepEqual([orgOf(service, 'gamma').pinned, orgOf(service, 'beta').pinned, orgOf(service, 'alpha').pinned], [0, 1, 2]);
  // A list that is not the stored set: stale, nothing written.
  refused(() => service.organizeOrder(OWNER, { pins: [c, b] }), PIPELINE_ORG_ERRORS.stale);
  refused(() => service.organizeOrder(OWNER, { pins: [c, b, b] }), PIPELINE_ORG_ERRORS.stale);
  refused(() => service.organizeOrder(OWNER, { pins: [c, b, 'ppl_nope'] }), PIPELINE_ORG_ERRORS.stale);
  assert.equal(orgOf(service, 'gamma').pinned, 0);
  refused(() => service.organizeOrder(OWNER, {}), PIPELINE_ORG_ERRORS.invalid);
});

// -- Quick switches --------------------------------------------------------------------

test('Quick switches: a declared switch, agents may run and pause; an undeclared key refused; a repeat answers the same entry', () => {
  const { service, make } = setup();
  const a = make('alpha', { switches: ['window', 'reviewer'] });
  const control = service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'control', controlKey: 'window' } });
  service.organizeQuick(OWNER, { add: { pipelineId: a, kind: 'agents_may_run' } });
  service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'pause' } });
  const again = service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'control', controlKey: 'window' } });
  assert.equal(again.entryId, control.entryId);
  assert.deepEqual(service.organizerOverview().quick.map((entry) => [entry.pipelineId, entry.kind, entry.controlKey]), [
    [a, 'control', 'window'], [a, 'agents_may_run', ''], [a, 'pause', ''],
  ]);
  assert.equal(refused(() => service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'control', controlKey: 'nobody' } }), PIPELINE_ORG_ERRORS.invalid).details.field, 'controlKey');
  refused(() => service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'other' } }), PIPELINE_ORG_ERRORS.invalid);
  refused(() => service.organizeQuick(OWNER, { add: { pipelineId: 'nope', kind: 'pause' } }), PIPELINE_ERRORS.notFound);
  const ids = service.organizerOverview().quick.map((entry) => entry.id);
  service.organizeOrder(OWNER, { quick: [ids[2], ids[0], ids[1]] });
  assert.deepEqual(service.organizerOverview().quick.map((entry) => entry.kind), ['pause', 'control', 'agents_may_run']);
  refused(() => service.organizeOrder(OWNER, { quick: [ids[2], ids[0]] }), PIPELINE_ORG_ERRORS.stale);
  assert.equal(service.organizeQuick(OWNER, { remove: ids[0] }).removed, true);
  assert.equal(service.organizeQuick(OWNER, { remove: ids[0] }).removed, false);
  assert.deepEqual(service.organizerOverview().quick.map((entry) => entry.kind), ['pause', 'agents_may_run']);
});

test('pruneControls: a control gone from the file takes its Quick switch with it; a renamed one does not follow', () => {
  const { service, make } = setup();
  make('alpha', { switches: ['window', 'reviewer'] });
  service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'control', controlKey: 'window' } });
  service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'control', controlKey: 'reviewer' } });
  service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'pause' } });
  service.update(OWNER, 'alpha', { text: text('alpha', { switches: ['shutter', 'reviewer'] }), version: 1 });
  assert.deepEqual(service.organizerOverview().quick.map((entry) => [entry.kind, entry.controlKey]), [['control', 'reviewer'], ['pause', '']]);
});

// -- the rules: no revision, owner only, lifecycle -----------------------------------------

test('an organizer write makes no revision and changes no version, updated_at, text, agents may run or control value', () => {
  const { db, service, changes, make } = setup();
  make('alpha');
  service.setAgentsMayRun(OWNER, 'alpha', true);
  service.setControl(OWNER, 'alpha', 'window', 'on');
  const before = untouched(db);
  const told = changes.length;
  service.organize(OWNER, 'alpha', { tags: ['nightly'], pinned: true });
  const entry = service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'control', controlKey: 'window' } });
  service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'agents_may_run' } });
  service.organizeOrder(OWNER, { pins: [service.read('alpha').id] });
  service.organizeQuick(OWNER, { remove: entry.entryId });
  service.organizeSort(OWNER, 'last_run');
  assert.equal(untouched(db), before);
  assert.equal(changes.length, told, 'nothing is told: no pipeline changed');
  assert.equal(service.read('alpha').version, 1);
  assert.equal(service.read('alpha').agentsMayRun, true);
});

test('owner only: an agent and a paired relay are refused on every organizer write and the pause switch; nothing is written', () => {
  const { db, service, make } = setup();
  make('alpha');
  const before = JSON.stringify(db.prepare(`SELECT * FROM ${PIPELINE_ORG_TAGS_TABLE}`).all());
  for (const actor of [AGENT, PEER, { kind: 'cli' }, null]) {
    refused(() => service.organize(actor, 'alpha', { tags: ['x'], pinned: true }), PIPELINE_ORG_ERRORS.ownerOnly);
    refused(() => service.organizeQuick(actor, { add: { pipelineId: 'alpha', kind: 'pause' } }), PIPELINE_ORG_ERRORS.ownerOnly);
    refused(() => service.organizeOrder(actor, { pins: [] }), PIPELINE_ORG_ERRORS.ownerOnly);
    refused(() => service.organizeSort(actor, 'last_run'), PIPELINE_ORG_ERRORS.ownerOnly);
    refused(() => service.setOwnerPause(actor, 'alpha', true), PIPELINE_ORG_ERRORS.ownerOnly);
    // The organizer itself refuses too, not only the service in front of it.
    refused(() => service.organizer.setPipeline(actor, service.read('alpha'), { tags: ['x'] }), PIPELINE_ORG_ERRORS.ownerOnly);
  }
  assert.equal(JSON.stringify(db.prepare(`SELECT * FROM ${PIPELINE_ORG_TAGS_TABLE}`).all()), before);
  assert.equal(service.read('alpha').paused, false);
  assert.equal(service.organizerOverview().sort, 'name');
});

test('rename keeps the rows; delete drops them in its transaction (others stay dense); a key made again starts clean', () => {
  const { db, service, make } = setup();
  const a = make('alpha');
  const b = make('beta');
  const c = make('gamma');
  for (const key of ['beta', 'alpha', 'gamma']) service.organize(OWNER, key, { pinned: true });
  service.organize(OWNER, 'alpha', { tags: ['nightly', 'assets'] });
  service.organizeQuick(OWNER, { add: { pipelineId: 'beta', kind: 'pause' } });
  service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'control', controlKey: 'window' } });
  service.organizeQuick(OWNER, { add: { pipelineId: 'alpha', kind: 'agents_may_run' } });
  service.organizeQuick(OWNER, { add: { pipelineId: 'gamma', kind: 'pause' } });
  service.setOwnerPause(OWNER, 'alpha', true);

  // Rename: the key changes by a text edit; the rows follow the id.
  service.update(OWNER, 'alpha', { text: text('omega'), version: 1 });
  assert.equal(service.read('omega').id, a);
  assert.deepEqual(orgOf(service, 'omega'), { pinned: 1, tags: ['assets', 'nightly'] });
  assert.deepEqual(service.read('omega').pausedBy, ['switch']);

  // Delete: all of its rows go, the others' positions are dense again.
  service.remove(OWNER, 'omega', { version: 2 });
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE pipeline_id = ?`).get(a).n;
  for (const table of ['pipeline_org_pins', PIPELINE_ORG_TAGS_TABLE, PIPELINE_ORG_QUICK_TABLE, PIPELINE_OWNER_PAUSE_TABLE]) assert.equal(count(table), 0, table);
  assert.deepEqual(db.prepare('SELECT pipeline_id, position FROM pipeline_org_pins ORDER BY position').all(), [{ pipeline_id: b, position: 0 }, { pipeline_id: c, position: 1 }]);
  assert.deepEqual(db.prepare(`SELECT pipeline_id, position FROM ${PIPELINE_ORG_QUICK_TABLE} ORDER BY position`).all(), [{ pipeline_id: b, position: 0 }, { pipeline_id: c, position: 1 }]);

  // The key is free again: a new id, no old pins, tags or pause.
  const again = make('omega');
  assert.notEqual(again, a);
  assert.deepEqual(orgOf(service, 'omega'), { pinned: null, tags: [] });
  assert.deepEqual(service.organizerOverview().tagCounts, {});
  assert.deepEqual([service.read('omega').paused, service.read('omega').pausedBy], [false, []]);
});

test('a refused delete (in use) leaves the organizer rows', () => {
  const { db, service, make } = setup();
  const kid = make('kid');
  make('top', { calls: ['kid'] });
  service.organize(OWNER, 'kid', { tags: ['child'], pinned: true });
  refused(() => service.remove(OWNER, 'kid', { version: 1 }), PIPELINE_ERRORS.inUse);
  assert.deepEqual(orgOf(service, 'kid'), { pinned: 0, tags: ['child'] });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pipeline_org_pins WHERE pipeline_id = ?').get(kid).n, 1);
});

test('sort: name by default, saved and read back; another value refused', () => {
  const { service } = setup();
  assert.equal(service.organizerOverview().sort, 'name');
  service.organizeSort(OWNER, 'last_change');
  assert.equal(service.organizerOverview().sort, 'last_change');
  refused(() => service.organizeSort(OWNER, 'random'), PIPELINE_ORG_ERRORS.invalid);
  assert.equal(service.organizerOverview().sort, 'last_change');
});

test('the list: org per pipeline, agentsMayRun with its reason; without migration 0088 PIPELINE_ORG_UNAVAILABLE and the plain list', () => {
  const { db, service, make } = setup();
  make('alpha');
  const listed = service.list()[0];
  assert.deepEqual(listed.org, { pinned: null, tags: [] });
  assert.equal(listed.agentsMayRun, false);
  assert.equal(service.list({ deleted: true })[0].org, undefined, 'the deleted view carries no organizer fields');
  service.setAgentsMayRun(OWNER, 'alpha', true);
  assert.equal(service.list()[0].agentsMayRunChange.reason, 'owner');

  for (const table of ['pipeline_org_pins', PIPELINE_ORG_TAGS_TABLE, PIPELINE_ORG_QUICK_TABLE, PIPELINE_OWNER_PAUSE_TABLE]) db.exec(`DROP TABLE ${table}`);
  const plain = createPipelineService({ db, selfRelayId: 'relay-a', logger: QUIET });
  assert.equal(plain.list()[0].org, undefined);
  assert.deepEqual([plain.list()[0].paused, plain.list()[0].pausedBy], [false, []]);
  assert.equal(plain.organizerOverview(), null);
  refused(() => plain.organize(OWNER, 'alpha', { tags: ['x'] }), PIPELINE_ORG_ERRORS.unavailable);
  refused(() => plain.setOwnerPause(OWNER, 'alpha', true), PIPELINE_ORG_ERRORS.unavailable);
  assert.equal(refused(() => plain.organizeSort(OWNER, 'name'), PIPELINE_ORG_ERRORS.unavailable).status, 503);
  // Pipelines keep working: a save and a delete.
  plain.update(OWNER, 'alpha', { text: text('alpha', { switches: [] }), version: 1 });
  plain.remove(OWNER, 'alpha', { version: 2 });
  assert.equal(plain.list().length, 0);
});

// -- attention --------------------------------------------------------------------------

test('attention: one code per reason; agents off counts only after an agent\'s edit', () => {
  assert.deepEqual(attentionOf({}), []);
  assert.deepEqual(attentionOf({ problemCount: 2 }), ['problems']);
  assert.deepEqual(attentionOf({ runs: { last: { state: 'failed' } } }), ['last_run_failed']);
  assert.deepEqual(attentionOf({ runs: { last: { state: 'held' } } }), ['last_run_failed']);
  assert.deepEqual(attentionOf({ runs: { last: { state: 'done' } } }), []);
  assert.deepEqual(attentionOf({ runs: { queued: 1 } }), ['queued']);
  assert.deepEqual(attentionOf({ runs: { queued: 0, full: true } }), ['queued']);
  assert.deepEqual(attentionOf({ mirror: { warning: { code: 'mirror_changed' } } }), ['mirror']);
  assert.deepEqual(attentionOf({ agentsMayRun: false, agentsMayRunChange: { reason: 'agent_edit' } }), ['agents_off_by_edit']);
  assert.deepEqual(attentionOf({ agentsMayRun: false, agentsMayRunChange: { reason: 'owner' } }), []);
  assert.deepEqual(attentionOf({ agentsMayRun: false }), []);
  assert.deepEqual(attentionOf({ agentsMayRun: true, agentsMayRunChange: { reason: 'agent_edit' } }), []);
});

// -- the owner's pause switch -------------------------------------------------------------------

test('pause switch: no revision, version, updated_at, text or mirror change; told as pause and resume; the epoch grows on each pause', () => {
  const { db, service, changes, make } = setup();
  const id = make('alpha');
  const before = untouched(db);
  const told = changes.length;
  const on = service.setOwnerPause(OWNER, 'alpha', true);
  assert.deepEqual(on, { ok: true, pipelineId: id, key: 'alpha', changed: true, paused: true, pausedBy: ['switch'] });
  assert.equal(untouched(db), before, 'the text, version, revisions and mirror stay');
  assert.deepEqual(changes.slice(told).map((change) => [change.action, change.version, change.paused]), [['pause', 1, true]]);
  assert.equal(service.read('alpha').pauseEpoch, 1);
  assert.equal(service.setOwnerPause(OWNER, 'alpha', true).changed, false, 'on again changes nothing');
  assert.equal(changes.length, told + 1);
  assert.deepEqual(service.setOwnerPause(OWNER, 'alpha', false).pausedBy, []);
  assert.deepEqual(changes.at(-1).action, 'resume');
  service.setOwnerPause(OWNER, 'alpha', true);
  assert.equal(service.read('alpha').pauseEpoch, 2);
  assert.equal(untouched(db), before);
  refused(() => service.setOwnerPause(OWNER, 'alpha', 'yes'), PIPELINE_ORG_ERRORS.invalid);
  refused(() => service.setOwnerPause(OWNER, 'nope', true), PIPELINE_ERRORS.notFound);
});

test('pause switch: effective pause is file OR switch; switching off is refused while the file pauses', () => {
  const { service, make } = setup();
  make('plain');
  make('filed', { paused: true });
  const state = (key) => [service.read(key).paused, service.read(key).pausedBy];
  assert.deepEqual(state('plain'), [false, []]);
  assert.deepEqual(state('filed'), [true, ['file']]);
  // Off while the file pauses and the switch is off already: nothing to do, no 409.
  assert.deepEqual(['changed', 'paused', 'pausedBy'].map((k) => service.setOwnerPause(OWNER, 'filed', false)[k]), [false, true, ['file']]);
  service.setOwnerPause(OWNER, 'plain', true);
  assert.deepEqual(state('plain'), [true, ['switch']]);
  // On while the file pauses: stored, both named.
  service.setOwnerPause(OWNER, 'filed', true);
  assert.deepEqual(state('filed'), [true, ['file', 'switch']]);
  // Off while the file pauses: refused, the switch stays on.
  const off = refused(() => service.setOwnerPause(OWNER, 'filed', false), PIPELINE_ORG_ERRORS.pausedInFile);
  assert.equal(off.status, 409);
  assert.match(off.message, /edit the file to resume/);
  assert.deepEqual(state('filed'), [true, ['file', 'switch']]);
  // The file stops pausing: the switch still holds it.
  service.update(OWNER, 'filed', { text: text('filed'), version: 1 });
  assert.deepEqual(state('filed'), [true, ['switch']]);
  service.setOwnerPause(OWNER, 'filed', false);
  assert.deepEqual(state('filed'), [false, []]);
  // The list says the same.
  assert.deepEqual(service.list().map((entry) => [entry.key, entry.paused, entry.pausedBy]), [['filed', false, []], ['plain', true, ['switch']]]);
});

// -- the switch pause in the engine and the triggers ----------------------------------------------

const runText = (key, { triggers = [] } = {}) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  ...(triggers.length ? ['triggers:', ...triggers.map((entry) => `  - ${entry}`)] : []),
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: x, type: text }]',
  '---',
  '',
);

function partsSetup() {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-18T08:00:00.000Z');
  const due = [];
  const schedules = createRelayScheduleService({
    db,
    stmts: {},
    now: () => clock,
    setTimer: (fn, ms) => {
      const entry = { fn, at: clock + ms, done: false };
      due.push(entry);
      return entry;
    },
    clearTimer: (entry) => { if (entry) entry.done = true; },
    logger: QUIET,
  });
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', relayEvents: { observeEvents() {} }, schedules: () => schedules, later: (fn) => fn(), logger: QUIET });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); }, onEvent() {}, cancel() {} });
  const h = {
    db,
    started,
    service: parts.service(),
    engine: parts.engine(),
    triggers: parts.triggers(),
    tick: async (ms) => {
      clock += ms;
      for (const entry of due) {
        if (!entry.done && entry.at <= clock) {
          entry.done = true;
          entry.fn();
        }
      }
      await h.engine.idle();
    },
    runs: (key) => db.prepare('SELECT r.* FROM pipeline_runs r JOIN pipelines p ON p.id = r.pipeline_id WHERE p.key = ? ORDER BY r.seq').all(key),
  };
  schedules.start();
  return h;
}

const holdsOf = (row) => JSON.parse(row.hold_json || '[]').map((entry) => entry.kind);

test('switch pause in the engine: a running run gets the pipeline_paused hold, a queued one waits, a new one is skipped; resume lifts the hold and starts the queued one', async () => {
  const h = partsSetup();
  h.service.create(OWNER, { text: runText('work'), state: 'active' });
  const first = h.triggers.run({ pipeline: 'work', inputs: { id: 'one' }, kind: 'manual', actor: OWNER });
  // One run at a time (run.parallel 1): the second waits in the queue.
  const second = h.triggers.run({ pipeline: 'work', inputs: { id: 'two' }, kind: 'manual', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual([first.run.state, h.engine.readRun(second.run.id).run.state], ['running', 'queued']);
  h.service.setOwnerPause(OWNER, 'work', true);
  await h.engine.idle();
  assert.ok(holdsOf(h.runs('work')[0]).includes('pipeline_paused'), 'the running run holds');
  assert.equal(h.engine.readRun(second.run.id).run.state, 'queued');
  // A new run while paused is a skipped row, as under run.paused.
  const third = h.triggers.run({ pipeline: 'work', inputs: { id: 'three' }, kind: 'manual', actor: OWNER });
  assert.equal(third.run.state, 'skipped');
  h.service.setOwnerPause(OWNER, 'work', false);
  await h.engine.idle();
  assert.ok(!holdsOf(h.runs('work')[0]).includes('pipeline_paused'), 'the hold is lifted');
  h.started[0].complete({ x: 'done' });
  await h.engine.idle();
  assert.notEqual(h.engine.readRun(second.run.id).run.state, 'queued', 'the queued run starts after resume');
});

test('switch pause in the triggers: one skipped row per pause, a second switch pause under the same version rows again; a file pause keeps its key', async () => {
  const h = partsSetup();
  h.service.create(OWNER, { text: runText('timed', { triggers: ['{ schedule: { name: tick, every_minutes: 5, inputs: { id: s } } }'] }), state: 'active' });
  const keys = () => h.runs('timed').map((row) => [row.state, JSON.parse(row.trigger_json).dedupeKey]);
  h.service.setOwnerPause(OWNER, 'timed', true);
  await h.tick(5 * 60_000); // the first slot of the pause: a skipped row
  await h.tick(5 * 60_000); // counted
  assert.deepEqual(keys(), [['skipped', 'paused:tick:1:s1']]);
  h.service.setOwnerPause(OWNER, 'timed', false);
  h.service.setOwnerPause(OWNER, 'timed', true);
  await h.tick(5 * 60_000); // the same version, a new pause: its own skipped row
  assert.deepEqual(keys(), [['skipped', 'paused:tick:1:s1'], ['skipped', 'paused:tick:1:s2']]);
  // A file pause alone keeps today's key.
  h.service.setOwnerPause(OWNER, 'timed', false);
  const view = h.service.read('timed');
  h.service.update(OWNER, 'timed', { text: runText('timed', { triggers: ['{ schedule: { name: tick, every_minutes: 5, inputs: { id: s } } }'] }).replace('version: 1\n', 'version: 1\nrun: { paused: true }\n'), version: view.version });
  await h.tick(5 * 60_000);
  assert.deepEqual(keys().at(-1), ['skipped', 'paused:tick:2']);
});

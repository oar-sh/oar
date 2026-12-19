import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import {
  createPipelineResources,
  isPeerTicket,
  ordinal,
  pipelineResourceHooks,
  resourceWaitText,
  segmentNeeds,
} from './pipeline-resources.mjs';

const QUIET = { warn() {}, log() {} };

function setup({ relayKey = () => 'relay-a', db = null, idPrefix = 'rw' } = {}) {
  const base = db || new Database(':memory:');
  if (!db) applySchema(base);
  let clock = Date.parse('2026-12-18T08:00:00.000Z');
  let serial = 0;
  let freed = 0;
  const resources = createPipelineResources({
    db: base,
    relayKey,
    onFreed: () => { freed += 1; },
    now: () => (clock += 1000),
    randomId: () => `${idPrefix}_${String(serial += 1).padStart(4, '0')}`,
    logger: QUIET,
  });
  return { db: base, resources, freed: () => freed };
}

// Paired relays' tickets need no step rows; local waits are read with their step.
const ticket = (n) => `peer:relay-b:stp_${n}`;

test('texts: ordinals, wait reasons, needs', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th']);
  assert.equal(resourceWaitText({ position: 2 }), 'waiting for GPU (2nd in line)');
  assert.equal(resourceWaitText({}), 'waiting for GPU');
  assert.deepEqual(segmentNeeds({ needs: ['gpu', 'gpu', 'ram', 5] }), ['gpu']);
  assert.deepEqual(segmentNeeds({}), []);
  assert.equal(isPeerTicket('peer:x:y'), true);
  assert.equal(isPeerTicket('stp_1'), false);
});

test('the GPU line: one holder, served in queue order; a release lets the next one in', () => {
  const { resources, freed } = setup();
  assert.deepEqual(resources.take({ stepId: ticket(1) }), { granted: true });
  assert.deepEqual(resources.take({ stepId: ticket(1) }), { granted: true }, 'a second take of the holder is still granted');
  assert.deepEqual(resources.take({ stepId: ticket(2) }), { granted: false, position: 2 });
  assert.deepEqual(resources.take({ stepId: ticket(3) }), { granted: false, position: 3 });
  assert.deepEqual(resources.line().map((entry) => [entry.position, entry.stepId, entry.granted, entry.peer]), [
    [1, ticket(1), true, true], [2, ticket(2), false, true], [3, ticket(3), false, true],
  ]);
  assert.equal(resources.release(ticket(1)), 1);
  assert.equal(freed(), 1, 'the line is told when a slot is freed');
  assert.equal(resources.release(ticket(1)), 0);
  assert.equal(freed(), 1, 'nothing open, nothing told');
  // The 3rd asks first, but the 2nd is ahead of it.
  assert.deepEqual(resources.take({ stepId: ticket(3) }), { granted: false, position: 2 });
  assert.deepEqual(resources.take({ stepId: ticket(2) }), { granted: true });
  resources.release(ticket(2));
  assert.deepEqual(resources.take({ stepId: ticket(3) }), { granted: true });
  assert.throws(() => resources.take({ stepId: '' }), /step id/);
  assert.throws(() => resources.take({ stepId: ticket(4), resource: 'ram' }), /known resource/);
});

test('a hold after a restart: granted ahead of the line, never over a holder; its release lets the line move', () => {
  const { resources, freed } = setup();
  assert.deepEqual(resources.take({ stepId: ticket(2) }), { granted: true });
  assert.deepEqual(resources.hold({ holdId: `${ticket(1)}#restart` }), { granted: false }, 'the holder keeps it');
  assert.deepEqual(resources.line().map((entry) => entry.stepId), [ticket(2)], 'nothing written');
  resources.release(ticket(2));

  assert.deepEqual(resources.take({ stepId: ticket(3) }), { granted: true });
  assert.deepEqual(resources.take({ stepId: ticket(4) }), { granted: false, position: 2 });
  resources.release(ticket(3));
  assert.deepEqual(resources.hold({ holdId: `${ticket(1)}#restart` }), { granted: true }, 'a process still running needs no place in the line');
  assert.deepEqual(resources.hold({ holdId: `${ticket(1)}#restart` }), { granted: true }, 'once');
  assert.deepEqual(resources.line().map((entry) => [entry.stepId, entry.granted]), [[ticket(4), false], [`${ticket(1)}#restart`, true]]);
  assert.deepEqual(resources.take({ stepId: ticket(4) }), { granted: false, position: 1 });
  const before = freed();
  assert.equal(resources.release(`${ticket(1)}#restart`), 1);
  assert.equal(freed(), before + 1);
  assert.deepEqual(resources.take({ stepId: ticket(4) }), { granted: true });
  assert.throws(() => resources.hold({ holdId: '' }), /an id/);
  assert.throws(() => resources.hold({ holdId: 'x', resource: 'ram' }), /known resource/);
});

test('a local wait whose step is gone is released on sight and does not block the line', () => {
  const { db, resources } = setup();
  // A local hold left behind (its step row is gone), as after a crash.
  db.prepare(`INSERT INTO pipeline_resource_waits (id, relay, resource, step_id, run_id, queued_at, granted_at, released_at)
    VALUES ('rw_old', 'relay-a', 'gpu', 'stp_gone', 'run_x', '2026-12-18T07:00:00.000Z', '2026-12-18T07:00:01.000Z', NULL)`).run();
  // The holder's step row does not exist: the next take sweeps it away.
  assert.deepEqual(resources.take({ stepId: ticket(1) }), { granted: true });
  assert.deepEqual(resources.line().map((entry) => entry.stepId), [ticket(1)]);
});

test('each relay key reads its own line', () => {
  const a = setup({ relayKey: () => 'relay-a' });
  const b = setup({ relayKey: () => 'relay-z', db: a.db, idPrefix: 'rz' });
  assert.deepEqual(a.resources.take({ stepId: ticket(1) }), { granted: true });
  assert.deepEqual(b.resources.take({ stepId: 'peer:relay-c:stp_9' }), { granted: true });
  assert.equal(a.resources.line().length, 1);
  assert.equal(b.resources.line().length, 1);
});

test('boot sweep: paired relays\' tickets do not survive a restart', () => {
  const { db, resources } = setup();
  resources.take({ stepId: ticket(1) });
  resources.take({ stepId: ticket(2) });
  const again = setup({ db, idPrefix: 'rb' }).resources;
  assert.equal(again.sweep(), 2);
  assert.deepEqual(again.line(), []);
  assert.deepEqual(again.take({ stepId: ticket(3) }), { granted: true });
});

// A line in memory: local waits carry their step's and run's state as the repository's join does.
function memoryLine(states) {
  const rows = [];
  const open = (row) => !row.released_at;
  const repository = {
    transaction: (fn) => fn(),
    insert: (row) => rows.push({ ...row, granted_at: null, released_at: null }),
    openOfStep: (stepId, resource) => rows.find((row) => open(row) && row.step_id === stepId && row.resource === resource) || null,
    line: (relay, resource) => rows.filter((row) => open(row) && row.relay === relay && row.resource === resource)
      .map((row) => ({ ...row, ...(states[row.step_id] || {}) })),
    grant: (id, at) => { rows.find((row) => row.id === id).granted_at = at; },
    release: (id, at) => { rows.find((row) => row.id === id).released_at = at; return 1; },
    releaseOfStep: (stepId, at) => rows.filter((row) => open(row) && row.step_id === stepId).map((row) => { row.released_at = at; return row; }).length,
  };
  return repository;
}

test('eligibility: a waiter of a run whose starts are not blocked may take the GPU though the run holds; one whose starts are blocked is passed over', () => {
  const states = {
    stp_gate: { step_state: 'waiting', run_state: 'holding' },
    stp_paused: { step_state: 'waiting', run_state: 'holding' },
    stp_run: { step_state: 'waiting', run_state: 'running' },
  };
  const runOf = { stp_gate: 'run_gate', stp_paused: 'run_paused', stp_run: 'run_run' };
  const asked = [];
  const warnings = [];
  let serial = 0;
  const make = (canStart) => createPipelineResources({
    db: {},
    repository: memoryLine(states),
    relayKey: () => 'relay-a',
    canStart,
    randomId: () => `rw_${serial += 1}`,
    logger: { warn: (line) => warnings.push(line) },
  });
  // The engine's rule: run_gate holds on a step's gate only (its starts go on); run_paused is paused.
  const engineRule = (runId) => {
    asked.push(runId);
    return runId !== 'run_paused';
  };
  const line = make(engineRule);
  assert.deepEqual(line.take({ stepId: 'stp_paused', runId: runOf.stp_paused }), { granted: false, position: 1 }, 'a paused run does not take it');
  assert.deepEqual(line.take({ stepId: 'stp_gate', runId: runOf.stp_gate }), { granted: true }, 'the gate-held run takes it, ahead of nothing else that may start');
  assert.deepEqual(line.take({ stepId: 'stp_run', runId: runOf.stp_run }), { granted: false, position: 3 });
  assert.ok(asked.includes('run_gate') && asked.includes('run_paused'), 'the engine is asked by run id');
  line.release('stp_gate');
  assert.deepEqual(line.take({ stepId: 'stp_run', runId: runOf.stp_run }), { granted: true }, 'the paused run\'s wait does not block the running one');

  // Without the engine's rule: a run that holds is passed over (the old reading).
  const plain = make(null);
  assert.deepEqual(plain.take({ stepId: 'stp_gate', runId: runOf.stp_gate }), { granted: false, position: 1 });
  assert.deepEqual(plain.take({ stepId: 'stp_run', runId: runOf.stp_run }), { granted: true });

  // A rule that throws counts as "may not start" and is logged.
  const broken = make(() => { throw new Error('db gone'); });
  assert.deepEqual(broken.take({ stepId: 'stp_gate', runId: runOf.stp_gate }), { granted: false, position: 1 });
  assert.ok(warnings.some((line) => line.includes('whether run run_gate may start steps could not be read: db gone')));
});

test('the hooks: beforeStart takes what a step needs or names its wait; onStepEnded frees it', () => {
  const calls = [];
  const fake = {
    take: ({ stepId, resource }) => {
      calls.push(['take', stepId, resource]);
      return stepId === 'stp_1' ? { granted: true } : { granted: false, position: 2 };
    },
    release: (stepId) => calls.push(['release', stepId]),
  };
  const hooks = pipelineResourceHooks({ resources: fake, needsOf: (step) => (step.id === 'stp_none' ? [] : ['gpu']) });
  assert.equal(hooks.beforeStart({ id: 'stp_1' }, { id: 'run_1' }), null);
  assert.deepEqual(hooks.beforeStart({ id: 'stp_2' }, { id: 'run_1' }), { wait: 'waiting for GPU (2nd in line)' });
  assert.equal(hooks.beforeStart({ id: 'stp_none' }, { id: 'run_1' }), null);
  hooks.onStepEnded({ id: 'stp_1' });
  assert.deepEqual(calls, [['take', 'stp_1', 'gpu'], ['take', 'stp_2', 'gpu'], ['release', 'stp_1']]);
});

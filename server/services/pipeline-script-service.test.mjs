import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PIPELINE_SCRIPT_SQL } from '../repositories/pipeline-script-repository.mjs';
import { PIPELINE_ERRORS as E, createPipelineService } from './pipeline-service.mjs';
import { PIPELINE_SCRIPT_ERRORS as SE, PIPELINE_SCRIPT_LIMITS, PIPELINE_SCRIPT_RENAMED_NOTE } from './pipeline-script-service.mjs';

// A pipeline's own scripts: names, versions, revisions, limits, the rename
// that rewrites the pipeline text, and the pipeline's problems kept in line,
// over the real pipeline service on an in-memory database.

const OWNER = { kind: 'person' };
const AGENT = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1' };
const lines = (...parts) => parts.join('\n');
const scripted = (key = 'demo', name = 'room.py') => lines(
  '---',
  `pipeline: ${key}`,
  'segments:',
  '  room:',
  '    type: script',
  `    script: ${name}`,
  '    args: [--machine, "{{ inputs.on }}"]',
  '    inputs: { on: inputs.on }',
  '  other:',
  '    type: script',
  `    script: ${name}`,
  '  plain:',
  '    type: script',
  '    command: [echo, hi]',
  'inputs:',
  '  - { name: on, type: text }',
  '---',
  '',
);

function setup({ cards = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const changes = [];
  let serial = 0;
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  const service = createPipelineService({
    db,
    selfRelayId: 'relay-a',
    now: () => (clock += 1000),
    randomId: (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`,
    onChange: (change) => changes.push(change),
    platform: 'linux',
    cards,
    logger: { warn() {} },
  });
  return { db, service, scripts: service.scripts, changes };
}

function refused(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.equal(error.code, code, error.message);
    return error;
  }
  return assert.fail(`expected ${code}`);
}

const pipelineRevisions = (service, key = 'demo') => service.revisions(key).revisions.length;
const codesOf = (service, key = 'demo') => service.read(key).problems.map((problem) => problem.code);

test('revisions are append-only: the repository has no UPDATE or DELETE on them', () => {
  for (const [name, sql] of Object.entries(PIPELINE_SCRIPT_SQL)) {
    if (/pipeline_script_revisions/.test(sql)) assert.doesNotMatch(sql, /\b(UPDATE|DELETE)\b/i, name);
  }
});

test('create: revision 1 with its diff; the pipeline\'s version, text and history stay; its problems follow', () => {
  const { service, scripts, changes } = setup();
  service.create(OWNER, { text: scripted() });
  assert.deepEqual(codesOf(service), ['script_unknown', 'script_unknown']);
  const before = service.read('demo');
  const made = scripts.create(OWNER, 'demo', { name: 'room.py', code: 'print("hi")\r\n\n', note: 'first' });
  assert.deepEqual(made, {
    ok: true, pipelineId: before.id, scriptId: 'psc_0002', name: 'room.py', version: 1, rev: 1,
    pipeline: { version: 1, problems: 0, usable: true },
  });
  const after = service.read('demo');
  assert.equal(after.version, before.version);
  assert.equal(after.text, before.text);
  assert.equal(pipelineRevisions(service), 1);
  assert.deepEqual(after.problems, []);
  assert.equal(after.usable, true);
  // CR LF made LF, the blank line at the end kept.
  const read = scripts.read('demo', 'room.py');
  assert.equal(read.code, 'print("hi")\n\n');
  assert.deepEqual({ size: read.size, lines: read.lines, empty: read.empty, usedBy: read.usedBy }, { size: 13, lines: 2, empty: false, usedBy: ['room', 'other'] });
  assert.deepEqual(after.scripts.map((entry) => [entry.name, entry.version, entry.usedBy]), [['room.py', 1, ['room', 'other']]]);
  const history = scripts.revisions('demo', 'room.py');
  assert.deepEqual(history.revisions.map(({ rev, action, note, changed }) => ({ rev, action, note, changed })), [{ rev: 1, action: 'create', note: 'first', changed: true }]);
  assert.match(scripts.revision('demo', 'room.py', 1).diff, /^--- \/dev\/null\n\+\+\+ room\.py \(revision 1\)\n/);
  assert.deepEqual(changes.at(-1), { pipelineId: before.id, key: 'demo', version: 1, action: 'script', script: { id: 'psc_0002', name: 'room.py', action: 'create', version: 1 } });
});

test('update: a stale version is refused with the pipeline\'s conflict shape; an unchanged save writes no revision', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  scripts.create(OWNER, 'demo', { name: 'room.py', code: 'a\n' });
  const saved = scripts.update(OWNER, 'demo', 'room.py', { code: 'b\n', version: 1 });
  assert.equal(saved.version, 2);
  const conflict = refused(() => scripts.update(AGENT, 'demo', 'room.py', { code: 'c\n', version: 1 }), E.conflict);
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.details, {
    pipelineId: service.read('demo').id, scriptId: saved.scriptId, name: 'room.py', version: 2, by: { kind: 'person', relayId: 'relay-a', conversationId: null, calledAs: null, relayName: '' }, at: scripts.revisions('demo', 'room.py').revisions[0].at,
  });
  assert.match(conflict.message, /changed since version 1 \(now 2\): changed by the owner/);
  assert.deepEqual(scripts.update(OWNER, 'demo', 'room.py', { code: 'b\r\n', version: 2 }), { ok: true, pipelineId: service.read('demo').id, scriptId: saved.scriptId, name: 'room.py', version: 2, unchanged: true });
  assert.equal(scripts.revisions('demo', 'room.py').revisions.length, 2);
  refused(() => scripts.update(OWNER, 'demo', 'room.py', { code: 'x' }), E.invalid);
  refused(() => scripts.update(OWNER, 'demo', 'nope.py', { code: 'x', version: 1 }), SE.notFound);
  refused(() => scripts.update(OWNER, 'nope', 'room.py', { code: 'x', version: 1 }), E.notFound);
});

test('names: the rules, and two names that differ only in case', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  for (const name of ['', '.hidden', 'end.', 'a..b', 'a b', 'a/b', '..', 'con', 'NUL.txt', 'com1.py', 'lpt9', 'x'.repeat(65), 'ä.py', '-x']) {
    refused(() => scripts.create(OWNER, 'demo', { name }), SE.name);
  }
  for (const name of ['room.py', '1x', 'a_b-c.tar.gz', 'x'.repeat(64), 'console.py', 'nul2']) scripts.create(OWNER, 'demo', { name });
  const taken = refused(() => scripts.create(OWNER, 'demo', { name: 'ROOM.py' }), SE.nameTaken);
  assert.equal(taken.status, 409);
  assert.deepEqual(taken.details, { pipelineId: service.read('demo').id, name: 'ROOM.py', scriptId: scripts.read('demo', 'room.py').id });
  // Another pipeline may use the same name.
  service.create(OWNER, { text: scripted('other') });
  assert.equal(scripts.create(OWNER, 'other', { name: 'room.py' }).version, 1);
  // A step names it exactly: another case is unknown, with a hint.
  service.create(OWNER, { text: scripted('cased', 'Room.py') });
  scripts.create(OWNER, 'cased', { name: 'room.py', code: 'x\n' });
  assert.match(service.read('cased').problems[0].message, /no script of this pipeline \(did you mean room\.py\?\)/);
});

test('limits: 256 KB of code, 50 scripts, 64 characters', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  const max = PIPELINE_SCRIPT_LIMITS.code;
  assert.equal(max, 256 * 1024);
  assert.equal(scripts.create(OWNER, 'demo', { name: 'big.py', code: 'x'.repeat(max) }).version, 1);
  const large = refused(() => scripts.create(OWNER, 'demo', { name: 'bigger.py', code: 'x'.repeat(max + 1) }), SE.tooLarge);
  assert.deepEqual(large.details, { field: 'code', max, size: max + 1 });
  // Bytes, not characters.
  refused(() => scripts.update(OWNER, 'demo', 'big.py', { code: 'ä'.repeat(max / 2 + 1), version: 1 }), SE.tooLarge);
  refused(() => scripts.create(OWNER, 'demo', { name: 'zero.py', code: 'a\u0000b' }), SE.code);
  for (let n = 2; n <= PIPELINE_SCRIPT_LIMITS.scripts; n += 1) scripts.create(OWNER, 'demo', { name: `s${n}.py` });
  assert.equal(PIPELINE_SCRIPT_LIMITS.scripts, 50);
  assert.equal(scripts.list('demo').scripts.length, 50);
  refused(() => scripts.create(OWNER, 'demo', { name: 's51.py' }), SE.limit);
  // A deleted one frees its place.
  scripts.remove(OWNER, 'demo', 's50.py', { version: 1 });
  assert.equal(scripts.create(OWNER, 'demo', { name: 's51.py' }).version, 1);
  refused(() => scripts.create(OWNER, 'demo', { name: 'x'.repeat(65) }), SE.name);
});

test('the problems of a stored pipeline follow its scripts: unknown, empty, program; the version stays', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  scripts.create(OWNER, 'demo', { name: 'room.py' });
  assert.deepEqual(codesOf(service), ['script_empty', 'script_empty']);
  scripts.update(OWNER, 'demo', 'room.py', { code: '  \n\t\n', version: 1 });
  assert.deepEqual(codesOf(service), ['script_empty', 'script_empty']);
  scripts.update(OWNER, 'demo', 'room.py', { code: 'print(1)\n', version: 2 });
  assert.deepEqual(codesOf(service), []);
  assert.equal(service.read('demo').version, 1);
  // An ending auto does not know: the #! line makes the file its own program.
  service.create(OWNER, { text: scripted('ruby', 'tool.rb') });
  scripts.create(OWNER, 'ruby', { name: 'tool.rb', code: 'puts 1\n' });
  assert.deepEqual(codesOf(service, 'ruby'), ['script_program', 'script_program']);
  scripts.update(OWNER, 'ruby', 'tool.rb', { code: '#!/usr/bin/env ruby\nputs 1\n', version: 1 });
  assert.deepEqual(codesOf(service, 'ruby'), []);
});

test('an active pipeline cannot be saved naming a script it lacks; with the script it can', () => {
  const { service, scripts } = setup();
  const error = refused(() => service.create(OWNER, { text: scripted(), state: 'active' }), E.unusable);
  assert.deepEqual(error.details.problems.map((problem) => problem.code), ['script_unknown', 'script_unknown']);
  service.create(OWNER, { text: scripted() });
  scripts.create(OWNER, 'demo', { name: 'room.py', code: 'print(1)\n' });
  assert.equal(service.update(OWNER, 'demo', { state: 'active', version: 1 }).state, 'active');
});

test('rename: the script and `script: <old>` in the text change together, as one "script renamed" pipeline revision', () => {
  const { service, scripts, changes } = setup();
  service.create(OWNER, { text: scripted() });
  const made = scripts.create(OWNER, 'demo', { name: 'room.py', code: 'print(1)\n' });
  const renamed = scripts.rename(OWNER, 'demo', 'room.py', { name: 'machine.py', version: 1, pipelineVersion: 1 });
  assert.deepEqual(renamed, {
    ok: true, pipelineId: made.pipelineId, scriptId: made.scriptId, name: 'machine.py', version: 2, rev: 2,
    pipeline: { version: 2, problems: 0, usable: true }, pipelineRev: 2,
  });
  const view = service.read('demo');
  assert.equal(view.version, 2);
  assert.equal(view.text, scripted('demo', 'machine.py'));
  assert.deepEqual(view.problems, []);
  const top = service.revisions('demo').revisions[0];
  assert.deepEqual({ rev: top.rev, action: top.action, note: top.note }, { rev: 2, action: 'update', note: PIPELINE_SCRIPT_RENAMED_NOTE });
  assert.equal(PIPELINE_SCRIPT_RENAMED_NOTE, 'script renamed');
  const history = scripts.revisions('demo', made.scriptId).revisions;
  assert.deepEqual(history.map(({ rev, action, name, note }) => ({ rev, action, name, note })), [
    { rev: 2, action: 'rename', name: 'machine.py', note: 'Renamed from room.py' },
    { rev: 1, action: 'create', name: 'room.py', note: '' },
  ]);
  assert.deepEqual(changes.slice(-2).map((change) => change.action), ['update', 'script']);
  // Only the case: the same script, a new name.
  assert.equal(scripts.rename(OWNER, 'demo', 'machine.py', { name: 'Machine.py', version: 2, pipelineVersion: 2 }).name, 'Machine.py');
  assert.match(service.read('demo').text, /script: Machine\.py/);
  // The same name: nothing changes.
  assert.equal(scripts.rename(OWNER, 'demo', 'Machine.py', { name: 'Machine.py', version: 3, pipelineVersion: 3 }).unchanged, true);
});

test('rename: a stale version of either, or a taken name, changes neither', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  scripts.create(OWNER, 'demo', { name: 'room.py', code: 'print(1)\n' });
  scripts.create(OWNER, 'demo', { name: 'spare.py', code: 'print(2)\n' });
  const unchanged = () => {
    const view = service.read('demo');
    assert.equal(view.version, 1);
    assert.equal(view.text, scripted());
    assert.equal(scripts.read('demo', 'room.py').version, 1);
    assert.equal(pipelineRevisions(service), 1);
  };
  const stalePipeline = refused(() => scripts.rename(OWNER, 'demo', 'room.py', { name: 'machine.py', version: 1, pipelineVersion: 0 }), E.conflict);
  assert.equal(stalePipeline.details.version, 1);
  assert.equal(stalePipeline.details.pipelineId, service.read('demo').id);
  unchanged();
  refused(() => scripts.rename(OWNER, 'demo', 'room.py', { name: 'machine.py', version: 2, pipelineVersion: 1 }), E.conflict);
  unchanged();
  refused(() => scripts.rename(OWNER, 'demo', 'room.py', { name: 'SPARE.py', version: 1, pipelineVersion: 1 }), SE.nameTaken);
  unchanged();
  refused(() => scripts.rename(OWNER, 'demo', 'room.py', { name: 'a..py', version: 1, pipelineVersion: 1 }), SE.name);
  refused(() => scripts.rename(OWNER, 'demo', 'room.py', { name: 'machine.py', version: 1 }), E.invalid);
  unchanged();
});

test('rename of a script no step names: no pipeline revision, but both versions are checked', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  scripts.create(OWNER, 'demo', { name: 'room.py', code: 'x\n' });
  scripts.create(OWNER, 'demo', { name: 'spare.py', code: 'x\n' });
  refused(() => scripts.rename(OWNER, 'demo', 'spare.py', { name: 'kept.py', version: 1, pipelineVersion: 5 }), E.conflict);
  const answer = scripts.rename(OWNER, 'demo', 'spare.py', { name: 'kept.py', version: 1, pipelineVersion: 1 });
  assert.equal(answer.name, 'kept.py');
  assert.equal(answer.pipelineRev, undefined);
  assert.equal(service.read('demo').version, 1);
  assert.equal(pipelineRevisions(service), 1);
});

test('rename onto the name a step already names fixes that step', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  scripts.create(OWNER, 'demo', { name: 'draft.py', code: 'x\n' });
  assert.deepEqual(codesOf(service), ['script_unknown', 'script_unknown']);
  const answer = scripts.rename(OWNER, 'demo', 'draft.py', { name: 'room.py', version: 1, pipelineVersion: 1 });
  assert.deepEqual(answer.pipeline, { version: 1, problems: 0, usable: true });
  assert.deepEqual(codesOf(service), []);
});

test('delete: refused while in use (script_in_use with the segments); a deleted one is restored only while its name is free', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  const made = scripts.create(OWNER, 'demo', { name: 'room.py', code: 'x\n' });
  const inUse = refused(() => scripts.remove(OWNER, 'demo', 'room.py', { version: 1 }), SE.inUse);
  assert.equal(inUse.status, 409);
  assert.deepEqual(inUse.details, { pipelineId: made.pipelineId, scriptId: made.scriptId, name: 'room.py', segments: ['room', 'other'] });
  assert.equal(scripts.read('demo', 'room.py').version, 1);

  const spare = scripts.create(OWNER, 'demo', { name: 'spare.py', code: 'y\n' });
  const gone = scripts.remove(OWNER, 'demo', 'spare.py', { version: 1, note: 'not needed' });
  assert.equal(gone.version, 2);
  assert.ok(gone.deletedAt);
  assert.deepEqual(scripts.list('demo').scripts.map((entry) => entry.name), ['room.py']);
  assert.deepEqual(scripts.list('demo', { deleted: true }).scripts.map((entry) => [entry.name, !!entry.deletedAt]), [['room.py', false], ['spare.py', true]]);
  refused(() => scripts.update(OWNER, 'demo', 'spare.py', { code: 'z\n', version: 2 }), SE.deleted);
  assert.equal(scripts.read('demo', 'spare.py').code, 'y\n');
  assert.equal(service.read('demo').version, 1);

  // Its name taken meanwhile (another case): restore refused.
  const taker = scripts.create(OWNER, 'demo', { name: 'SPARE.py' });
  refused(() => scripts.restore(OWNER, 'demo', spare.scriptId, { version: 2 }), SE.nameTaken);
  scripts.remove(OWNER, 'demo', taker.scriptId, { version: 1 });
  refused(() => scripts.restore(OWNER, 'demo', spare.scriptId, { version: 1 }), E.conflict);
  const back = scripts.restore(OWNER, 'demo', spare.scriptId, { version: 2 });
  assert.equal(back.version, 3);
  assert.equal(back.deletedAt, undefined);
  refused(() => scripts.restore(OWNER, 'demo', spare.scriptId, { version: 3 }), SE.notDeleted);
  assert.deepEqual(scripts.revisions('demo', spare.scriptId).revisions.map((entry) => entry.action), ['restore', 'delete', 'create']);
});

test('revert: the code of an older revision as a new one; the same code writes nothing', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  scripts.create(OWNER, 'demo', { name: 'room.py', code: 'one\n' });
  scripts.update(OWNER, 'demo', 'room.py', { code: 'two\n', version: 1 });
  const back = scripts.revert(OWNER, 'demo', 'room.py', { rev: 1, version: 2 });
  assert.equal(back.version, 3);
  assert.equal(scripts.read('demo', 'room.py').code, 'one\n');
  const top = scripts.revision('demo', 'room.py', 3);
  assert.deepEqual([top.action, top.note, top.code], ['revert', 'Reverted to revision 1', 'one\n']);
  assert.match(top.diff, /-two\n\+one\n/);
  assert.equal(scripts.revert(OWNER, 'demo', 'room.py', { rev: 1, version: 3 }).unchanged, true);
  refused(() => scripts.revert(OWNER, 'demo', 'room.py', { rev: 9, version: 3 }), SE.revisionNotFound);
  refused(() => scripts.revision('demo', 'room.py', 9), SE.revisionNotFound);
  // Revert of the pipeline does not touch its scripts.
  service.update(OWNER, 'demo', { text: `${scripted()}\nmore\n`, version: 1 });
  service.revert(OWNER, 'demo', { rev: 1, version: 2 });
  assert.equal(scripts.read('demo', 'room.py').version, 3);
});

test('who writes: the cli token and an agent without a session are refused; an agent\'s write turns "Agents may run" off', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  refused(() => scripts.create({ kind: 'cli', relayId: 'relay-a' }, 'demo', { name: 'a.py' }), E.readOnlyCaller);
  refused(() => scripts.create({ kind: 'agent', relayId: 'relay-a' }, 'demo', { name: 'a.py' }), E.readOnlyCaller);
  service.setAgentsMayRun(OWNER, 'demo', true);
  scripts.create(OWNER, 'demo', { name: 'room.py', code: 'x\n' });
  assert.equal(service.read('demo').agentsMayRun, true);
  scripts.update(AGENT, 'demo', 'room.py', { code: 'y\n', version: 1 });
  const view = service.read('demo');
  assert.equal(view.agentsMayRun, false);
  assert.equal(view.agentsMayRunChange.reason, 'agent_edit');
});

test('every script write by an agent turns "Agents may run" off, and the agent cannot turn it on again', () => {
  const pipelineVersion = (service) => service.read('demo').version;
  const writes = {
    create: { prepare() {}, write: (scripts) => scripts.create(AGENT, 'demo', { name: 'a.py' }) },
    update: {
      prepare: (scripts) => scripts.create(OWNER, 'demo', { name: 'room.py', code: 'one\n' }),
      write: (scripts) => scripts.update(AGENT, 'demo', 'room.py', { code: 'two\n', version: 1 }),
    },
    revert: {
      prepare(scripts) {
        scripts.create(OWNER, 'demo', { name: 'room.py', code: 'one\n' });
        scripts.update(OWNER, 'demo', 'room.py', { code: 'two\n', version: 1 });
      },
      write: (scripts) => scripts.revert(AGENT, 'demo', 'room.py', { rev: 1, version: 2 }),
    },
    // No segment names it: the pipeline's text and version stay.
    'rename unused': {
      prepare: (scripts) => scripts.create(OWNER, 'demo', { name: 'spare.py' }),
      write: (scripts, service) => scripts.rename(AGENT, 'demo', 'spare.py', { name: 'extra.py', version: 1, pipelineVersion: pipelineVersion(service) }),
    },
    'rename used': {
      prepare: (scripts) => scripts.create(OWNER, 'demo', { name: 'room.py', code: 'x\n' }),
      write: (scripts, service) => scripts.rename(AGENT, 'demo', 'room.py', { name: 'hall.py', version: 1, pipelineVersion: pipelineVersion(service) }),
    },
    delete: {
      prepare: (scripts) => scripts.create(OWNER, 'demo', { name: 'spare.py' }),
      write: (scripts) => scripts.remove(AGENT, 'demo', 'spare.py', { version: 1 }),
    },
    restore: {
      prepare(scripts) {
        scripts.create(OWNER, 'demo', { name: 'spare.py' });
        scripts.remove(OWNER, 'demo', 'spare.py', { version: 1 });
      },
      write: (scripts) => scripts.restore(AGENT, 'demo', 'spare.py', { version: 2 }),
    },
  };
  for (const [label, { prepare, write }] of Object.entries(writes)) {
    const { service, scripts } = setup();
    service.create(OWNER, { text: scripted() });
    prepare(scripts);
    service.setAgentsMayRun(OWNER, 'demo', true);
    assert.equal(service.read('demo').agentsMayRun, true, label);
    const before = pipelineVersion(service);
    assert.equal(write(scripts, service).ok, true, label);
    if (label === 'rename unused') assert.equal(pipelineVersion(service), before, label);
    const view = service.read('demo');
    assert.equal(view.agentsMayRun, false, label);
    assert.equal(view.agentsMayRunChange.reason, 'agent_edit', label);
    refused(() => service.setAgentsMayRun(AGENT, 'demo', true), E.ownerOnly);
    assert.equal(service.read('demo').agentsMayRun, false, label);
  }
});

test('a script write by an agent: kept with keepAccess and the owner\'s setting on, else off with one card naming the script and its rev; a rename leaves one card', () => {
  const raised = [];
  const withdrawn = [];
  const cards = {
    raise: (card) => { raised.push(card); return `ask_${raised.length}`; },
    withdraw: (id) => withdrawn.push(id),
  };
  const { service, scripts } = setup({ cards });
  service.create(OWNER, { text: scripted() });
  scripts.create(OWNER, 'demo', { name: 'room.py', code: 'one\n' });
  service.setAgentsMayRun(OWNER, 'demo', true);
  service.setAgentEditsKeep(OWNER, 'demo', true);

  const kept = scripts.update(AGENT, 'demo', 'room.py', { code: 'two\n', version: 1, keepAccess: true });
  assert.equal(kept.agentsMayRunKept.script.name, 'room.py');
  assert.equal(kept.agentsMayRunKept.script.version, 2);
  assert.equal(kept.agentsMayRunOff, undefined);
  assert.equal(service.read('demo').agentsMayRun, true);
  assert.equal(raised.length, 0);

  // Without the caller's keepAccess (no edit grant held), it goes off and the owner gets a card.
  const off = scripts.update(AGENT, 'demo', 'room.py', { code: 'three\n', version: 2 });
  assert.deepEqual(off.agentsMayRunOff.pipelines.map((entry) => entry.key), ['demo']);
  assert.equal(service.read('demo').agentsMayRun, false);
  assert.equal(raised.length, 1);
  assert.equal(raised[0].system, 'pipeline_access');
  assert.deepEqual(raised[0].options, ['Turn on again', 'Show diff']);
  assert.match(raised[0].question, /script room\.py \(rev 3\) of pipeline demo/);
  assert.match(raised[0].detail, /-two\n\+three/);
  assert.equal(raised[0].ref.scriptName, 'room.py');
  assert.equal(raised[0].ref.scriptRev, 3);

  // A rename of a used script writes the pipeline too: the old card goes, one new card stays.
  service.setAgentsMayRun(OWNER, 'demo', true);
  assert.deepEqual(withdrawn, ['ask_1']);
  service.setAgentEditsKeep(OWNER, 'demo', false);
  scripts.rename(AGENT, 'demo', 'room.py', { name: 'hall.py', version: 3, pipelineVersion: service.read('demo').version });
  assert.equal(service.read('demo').agentsMayRun, false);
  assert.equal(raised.length - withdrawn.length, 1, JSON.stringify({ raised: raised.length, withdrawn }));
  assert.equal(service.read('demo').agentsMayRunCard, true);
});

test('restore by name: a deleted script wins over a live one of that name in another case, and the name is taken', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  const spare = scripts.create(OWNER, 'demo', { name: 'spare.py' });
  scripts.remove(OWNER, 'demo', 'spare.py', { version: 1 });
  scripts.create(OWNER, 'demo', { name: 'SPARE.py' });
  refused(() => scripts.restore(OWNER, 'demo', 'spare.py', { version: 2 }), SE.nameTaken);
  refused(() => scripts.restore(OWNER, 'demo', 'SPARE.py', { version: 2 }), SE.nameTaken);
  refused(() => scripts.restore(OWNER, 'demo', spare.scriptId, { version: 2 }), SE.nameTaken);
  // Only a live script of that name and no deleted one: not deleted.
  scripts.create(OWNER, 'demo', { name: 'live.py' });
  refused(() => scripts.restore(OWNER, 'demo', 'live.py', { version: 1 }), SE.notDeleted);
});

test('a deleted pipeline keeps its scripts: read, never written', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: lines('---', 'pipeline: demo', 'segments:', '  a: { type: agent }', '---', '') });
  const made = scripts.create(OWNER, 'demo', { name: 'room.py', code: 'x\n' });
  service.remove(OWNER, 'demo', { version: 1 });
  assert.equal(scripts.read(made.pipelineId, 'room.py').code, 'x\n');
  assert.equal(scripts.list(made.pipelineId).scripts.length, 1);
  refused(() => scripts.update(OWNER, made.pipelineId, 'room.py', { code: 'y\n', version: 1 }), E.deleted);
});

test('pipelines with command, and one with a segment named scripts, read and write as before', () => {
  const { service, scripts } = setup();
  const text = lines('---', 'pipeline: plain', 'segments:', '  scripts:', '    type: script', '    command: [python3, tool.py, "{{ inputs.x }}"]', '    inputs: { x: inputs.x }', 'inputs:', '  - { name: x, type: text }', '---', '');
  assert.equal(service.create(OWNER, { text, state: 'active' }).state, 'active');
  assert.deepEqual(service.read('plain').problems, []);
  assert.deepEqual(service.read('plain').scripts, []);
  assert.equal(service.update(OWNER, 'plain', { text: text.replace('tool.py', 'tool2.py'), version: 1 }).version, 2);
  assert.deepEqual(scripts.list('plain').scripts, []);
});

test('pinned and revisionCode: what a run takes of the scripts it names', () => {
  const { service, scripts } = setup();
  service.create(OWNER, { text: scripted() });
  const made = scripts.create(OWNER, 'demo', { name: 'room.py', code: 'one\n' });
  scripts.update(OWNER, 'demo', 'room.py', { code: 'two\n', version: 1 });
  assert.deepEqual(scripts.pinned(made.pipelineId, ['room.py', 'ROOM.py', 'none.py']), { 'room.py': { id: made.scriptId, rev: 2 } });
  assert.deepEqual(scripts.revisionCode(made.scriptId, 1), { name: 'room.py', code: 'one\n' });
  assert.equal(scripts.revisionCode(made.scriptId, 9), null);
});

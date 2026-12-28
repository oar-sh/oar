import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PIPELINE_SQL, createPipelineRepository } from '../repositories/pipeline-repository.mjs';
import { hashMirrorText } from './pipeline-mirror.mjs';
import { PIPELINE_ERRORS, PIPELINE_LIMITS, PipelineError, RESERVED_PIPELINE_KEYS, createPipelineService } from './pipeline-service.mjs';
import { PIPELINE_CHECKS_VERSION } from '../../shared/pipeline-format.mjs';

const lines = (...parts) => parts.join('\n');
const OWNER = { kind: 'person' };
const AGENT = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1', calledAs: 'conv-1b', relayName: 'relay A' };

const TEXT = lines(
  '---',
  '# the demo pipeline',
  'pipeline: demo',
  'title: Demo',
  'version: 1',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  design:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: board, type: image }]',
  '  gate:',
  '    type: owner_gate',
  '    inputs: { board: design.board }',
  '    options: [approve, redo]',
  '    on: { redo: design }',
  '---',
  '',
  '## design',
  '',
  'Draw {{inputs.id}}.',
  '',
);
// The same pipeline with a wire to a port that is not there.
const MISWIRED = TEXT.replace('{ board: design.board }', '{ board: design.sheet }');

function setup(options = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  const changes = [];
  let serial = 0;
  const service = createPipelineService({
    db,
    selfRelayId: 'relay-a',
    now: () => (clock += 1000),
    randomId: (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`,
    onChange: (change) => changes.push(change),
    logger: { warn() {} },
    ...options,
  });
  return { db, service, changes };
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

test('create: the pipeline, its first revision and what is told', () => {
  const { db, service, changes } = setup();
  const made = service.create(AGENT, { text: TEXT, note: 'first' });
  assert.deepEqual(made, { ok: true, pipelineId: 'ppl_0001', key: 'demo', state: 'draft', version: 1, rev: 1, mirror: null });
  assert.deepEqual(changes, [{ pipelineId: 'ppl_0001', key: 'demo', version: 1, action: 'create' }]);

  const read = service.read('demo');
  assert.deepEqual(service.read('ppl_0001'), read);
  assert.deepEqual(service.read('DEMO'), read);
  assert.equal(read.text, TEXT);
  assert.deepEqual({ id: read.id, key: read.key, title: read.title, state: read.state, paused: read.paused, version: read.version, home: read.homeRelayId }, {
    id: 'ppl_0001', key: 'demo', title: 'Demo', state: 'draft', paused: false, version: 1, home: 'relay-a',
  });
  assert.deepEqual(read.createdBy, { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1', calledAs: 'conv-1b', relayName: 'relay A' });
  assert.equal(read.createdAt, '2026-12-01T08:00:01.000Z');
  assert.equal(read.model.segments.design.prompt, 'Draw {{inputs.id}}.');
  assert.deepEqual([read.errors, read.problems, read.usable], [[], [], true]);
  // The stored model is the parsed text.
  assert.deepEqual(JSON.parse(db.prepare('SELECT model_json FROM pipelines').get().model_json), read.model);

  const first = service.revision('demo', 1);
  assert.deepEqual({ rev: first.rev, action: first.action, note: first.note, actor: first.actor.conversationId, text: first.text }, { rev: 1, action: 'create', note: 'first', actor: 'conv-1', text: TEXT });
  assert.ok(first.diff.startsWith('--- /dev/null\n+++ demo (revision 1)\n@@ -0,0 +1,22 @@\n+---\n+# the demo pipeline\n'));

  // An empty draft from a key and a title.
  const blank = service.create(OWNER, { key: 'Blank', title: 'A blank one' });
  assert.equal(blank.key, 'blank');
  assert.equal(service.read('blank').text, '---\npipeline: blank\ntitle: A blank one\nversion: 1\n---\n');
  assert.deepEqual(service.read('blank').createdBy, { kind: 'person', relayId: 'relay-a', conversationId: null, calledAs: null, relayName: '' });
  assert.deepEqual(service.list().map((item) => [item.key, item.state, item.version, item.problemCount]), [['blank', 'draft', 1, 0], ['demo', 'draft', 1, 0]]);
});

test('create and update refuse what cannot be stored', () => {
  const { service, changes } = setup();
  refused(() => service.create(OWNER, {}), PIPELINE_ERRORS.invalid);
  refused(() => service.create(OWNER, { text: '   ' }), PIPELINE_ERRORS.invalid);
  refused(() => service.create(OWNER, { text: TEXT, state: 'running' }), PIPELINE_ERRORS.invalid);
  refused(() => service.create(OWNER, { text: TEXT, key: 'other' }), PIPELINE_ERRORS.invalid);
  refused(() => service.create(OWNER, { key: 'Not A Key' }), PIPELINE_ERRORS.unusable);
  assert.equal(refused(() => service.create(OWNER, { text: `${TEXT}${'x'.repeat(PIPELINE_LIMITS.text)}` }), PIPELINE_ERRORS.tooLong).status, 400);
  refused(() => service.create(OWNER, { text: TEXT, note: 'n'.repeat(PIPELINE_LIMITS.note + 1) }), PIPELINE_ERRORS.tooLong);
  // Who may write.
  refused(() => service.create({ kind: 'cli' }, { text: TEXT }), PIPELINE_ERRORS.readOnlyCaller);
  refused(() => service.create({ kind: 'agent', relayId: 'relay-a' }, { text: TEXT }), PIPELINE_ERRORS.readOnlyCaller);
  refused(() => service.create({ kind: 'peer', conversationId: 'conv-9' }, { text: TEXT }), PIPELINE_ERRORS.invalid);
  refused(() => service.create({ kind: 'person', relayId: 'relay-b' }, { text: TEXT }), PIPELINE_ERRORS.invalid);
  refused(() => service.create({ kind: 'robot' }, { text: TEXT }), PIPELINE_ERRORS.invalid);
  refused(() => service.create(null, { text: TEXT }), PIPELINE_ERRORS.invalid);
  assert.deepEqual(service.list(), []);
  assert.deepEqual(changes, []);

  service.create(OWNER, { text: TEXT });
  const taken = refused(() => service.create(OWNER, { text: TEXT.replace('pipeline: demo', 'pipeline: demo') }), PIPELINE_ERRORS.keyTaken);
  assert.deepEqual([taken.status, taken.details], [409, { key: 'demo', pipelineId: 'ppl_0001' }]);
  refused(() => service.read('nothing'), PIPELINE_ERRORS.notFound);
  refused(() => service.read(''), PIPELINE_ERRORS.invalid);
  refused(() => service.update(OWNER, 'demo', { text: TEXT, model: {} }), PIPELINE_ERRORS.invalid);
  refused(() => service.update(OWNER, 'demo', { model: { pipeline: 'demo', bad: () => 1 } }), PIPELINE_ERRORS.invalid);
  refused(() => service.update(OWNER, 'nothing', { text: TEXT }), PIPELINE_ERRORS.notFound);
});

test('the literal route names are reserved: create and rename refuse them', () => {
  const { service, changes } = setup();
  assert.deepEqual(RESERVED_PIPELINE_KEYS, ['check', 'schema', 'script-programs']);
  for (const key of RESERVED_PIPELINE_KEYS) {
    const fromKey = refused(() => service.create(OWNER, { key }), PIPELINE_ERRORS.keyReserved);
    assert.deepEqual([fromKey.status, fromKey.details], [400, { key, field: 'pipeline', reserved: ['check', 'schema', 'script-programs'] }]);
    refused(() => service.create(OWNER, { key: key.toUpperCase() }), PIPELINE_ERRORS.keyReserved);
    refused(() => service.create(OWNER, { text: TEXT.replace('pipeline: demo', `pipeline: ${key}`) }), PIPELINE_ERRORS.keyReserved);
  }
  assert.deepEqual([service.list(), changes], [[], []]);

  // A rename into a reserved key is refused and changes nothing.
  service.create(OWNER, { text: TEXT });
  refused(() => service.update(OWNER, 'demo', { text: TEXT.replace('pipeline: demo', 'pipeline: schema') }), PIPELINE_ERRORS.keyReserved);
  refused(() => service.update(OWNER, 'demo', { model: { ...service.read('demo').model, pipeline: 'check' } }), PIPELINE_ERRORS.keyReserved);
  assert.deepEqual([service.read('demo').version, changes.length], [1, 1]);
  // Keys that only contain a reserved word are fine.
  assert.equal(service.create(OWNER, { key: 'schema-check' }).key, 'schema-check');
});

test('a text that does not read is refused in every state, with its lines', () => {
  const { service } = setup();
  for (const state of ['draft', 'active']) {
    const error = refused(() => service.create(OWNER, { text: TEXT.replace('title: Demo', 'title: &a Demo').replace('## design', '## nobody'), state }), PIPELINE_ERRORS.unusable);
    assert.equal(error.status, 422);
    assert.match(error.message, /cannot be read: line 4: anchors/);
    assert.deepEqual(error.details.errors.map((entry) => [entry.line, entry.code]), [[4, 'yaml']]);
    assert.deepEqual(error.details.problems, []);
  }
  const error = refused(() => service.create(OWNER, { text: TEXT.replace('## design', '## nobody').replace('version: 1', 'version: 7') }), PIPELINE_ERRORS.unusable);
  assert.match(error.message, /line 5: .* \(and 1 more\)/);
  assert.deepEqual(error.details.errors.map((entry) => [entry.line, entry.code]), [[5, 'format_version'], [20, 'section_unknown']]);
  assert.deepEqual(service.list(), []);
});

test('wiring problems: a draft keeps them as warnings, active refuses them', () => {
  const { service } = setup();
  const refusal = refused(() => service.create(OWNER, { text: MISWIRED, state: 'active' }), PIPELINE_ERRORS.unusable);
  assert.match(refusal.message, /an active pipeline must be free of problems: line 15: segment gate, input board: segment design has no output sheet; save it as a draft/);
  assert.deepEqual(refusal.details.problems.map((problem) => [problem.line, problem.code, problem.path.join('.')]), [[15, 'wire_unknown_port', 'segments.gate.inputs.board']]);

  service.create(OWNER, { text: MISWIRED });
  const draft = service.read('demo');
  assert.equal(draft.state, 'draft');
  assert.equal(draft.usable, false);
  assert.deepEqual(draft.errors, []);
  assert.deepEqual(draft.problems.map((problem) => [problem.line, problem.code]), [[15, 'wire_unknown_port']]);
  assert.deepEqual(service.list().map((item) => item.problemCount), [1]);
  // It cannot become active as it is, and stays a draft.
  refused(() => service.update(OWNER, 'demo', { state: 'active' }), PIPELINE_ERRORS.unusable);
  assert.equal(service.read('demo').version, 1);
  // Repaired and activated in one write; after that a broken text is refused.
  const fixed = service.update(OWNER, 'demo', { text: TEXT, state: 'active' });
  assert.deepEqual([fixed.state, fixed.version], ['active', 2]);
  assert.equal(service.read('demo').usable, true);
  refused(() => service.update(OWNER, 'demo', { text: MISWIRED }), PIPELINE_ERRORS.unusable);
  // Back to draft, the broken text may be kept.
  assert.equal(service.update(OWNER, 'demo', { text: MISWIRED, state: 'draft' }).version, 3);
});

test('update: every change is a revision with its actor and its diff', () => {
  const { db, service, changes } = setup();
  service.create(OWNER, { text: TEXT });
  const next = TEXT.replace('Draw {{inputs.id}}.', 'Draw {{inputs.id}} in three views.');
  const saved = service.update(AGENT, 'demo', { text: next, version: 1, note: 'more views' });
  assert.deepEqual(saved, { ok: true, pipelineId: 'ppl_0001', key: 'demo', state: 'draft', version: 2, rev: 2, mirror: null });
  assert.deepEqual(changes.at(-1), { pipelineId: 'ppl_0001', key: 'demo', version: 2, action: 'update' });
  const second = service.revision('demo', 2);
  assert.deepEqual({ action: second.action, note: second.note, actor: second.actor, at: second.at }, {
    action: 'update', note: 'more views', actor: { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1', calledAs: 'conv-1b', relayName: 'relay A' }, at: '2026-12-01T08:00:02.000Z',
  });
  assert.equal(second.text, next);
  assert.equal(second.diff, lines(
    '--- demo (revision 1)',
    '+++ demo (revision 2)',
    '@@ -19,4 +19,4 @@',
    ' ',
    ' ## design',
    ' ',
    '-Draw {{inputs.id}}.',
    '+Draw {{inputs.id}} in three views.',
    '',
  ));
  assert.equal(service.read('demo').updatedAt, '2026-12-01T08:00:02.000Z');

  // The same text and state again: no revision, nothing told.
  const told = changes.length;
  assert.deepEqual(service.update(OWNER, 'demo', { text: next }), { ok: true, pipelineId: 'ppl_0001', key: 'demo', state: 'draft', version: 2, unchanged: true });
  assert.deepEqual(service.update(OWNER, 'demo', {}), { ok: true, pipelineId: 'ppl_0001', key: 'demo', state: 'draft', version: 2, unchanged: true });
  assert.equal(changes.length, told);

  // A state change alone is a revision with an empty diff.
  assert.equal(service.update(OWNER, 'demo', { state: 'active' }).version, 3);
  assert.equal(service.revision('demo', 3).diff, '');
  // CRLF line ends and a byte order mark are not kept.
  assert.equal(service.update(OWNER, 'demo', { text: `\ufeff${next.replaceAll('\n', '\r\n')}` }).unchanged, true);

  // The text is the single source: title, key and paused follow it.
  const renamed = next.replace('pipeline: demo', 'pipeline: demo-two').replace('title: Demo', 'title: Second').replace('version: 1', 'version: 1\nrun: { paused: true }');
  const moved = service.update(OWNER, 'demo', { text: renamed });
  assert.deepEqual([moved.key, moved.version], ['demo-two', 4]);
  const now = service.read('demo-two');
  assert.deepEqual([now.title, now.paused, now.id], ['Second', true, 'ppl_0001']);
  refused(() => service.read('demo'), PIPELINE_ERRORS.notFound);
  assert.ok(service.revision('demo-two', 4).diff.startsWith('--- demo (revision 3)\n+++ demo-two (revision 4)\n'));
  // A key another pipeline holds cannot be taken.
  service.create(OWNER, { key: 'other' });
  const taken = refused(() => service.update(OWNER, 'other', { text: renamed }), PIPELINE_ERRORS.keyTaken);
  assert.deepEqual(taken.details, { key: 'demo-two', pipelineId: 'ppl_0001' });

  const history = service.revisions('demo-two');
  assert.deepEqual(history.revisions.map((entry) => [entry.rev, entry.action, entry.changed]), [[4, 'update', true], [3, 'update', false], [2, 'update', true], [1, 'create', true]]);
  assert.equal(history.nextBefore, null);
  const page = service.revisions('demo-two', { limit: 2 });
  assert.deepEqual([page.revisions.map((entry) => entry.rev), page.nextBefore], [[4, 3], 3]);
  assert.deepEqual(service.revisions('demo-two', { limit: 2, before: page.nextBefore }).revisions.map((entry) => entry.rev), [2, 1]);
  refused(() => service.revision('demo-two', 9), PIPELINE_ERRORS.revisionNotFound);
  // version is the latest revision's number, always.
  assert.deepEqual(db.prepare('SELECT p.version, MAX(r.rev) AS rev FROM pipelines p JOIN pipeline_revisions r ON r.pipeline_id = p.id GROUP BY p.id ORDER BY p.id').all(), [
    { version: 4, rev: 4 }, { version: 1, rev: 1 },
  ]);
});

test('update with a model: written over the text, so untouched lines and comments stay', () => {
  const { service } = setup();
  service.create(OWNER, { text: TEXT });
  const { model, version } = service.read('demo');
  model.segments.gate.options.push('later');
  model.segments.design.prompt = 'Draw it.';
  service.update(OWNER, 'demo', { model, version });
  assert.equal(service.read('demo').text, TEXT.replace('options: [approve, redo]', 'options: [approve, redo, later]').replace('Draw {{inputs.id}}.', 'Draw it.'));
  assert.deepEqual(service.read('demo').model, model);
  // An unchanged model changes nothing.
  assert.equal(service.update(OWNER, 'demo', { model: service.read('demo').model }).unchanged, true);
  // A model that does not check out is refused like its text would be.
  const broken = service.read('demo').model;
  broken.segments.design.type = 'wizard';
  assert.match(refused(() => service.update(OWNER, 'demo', { model: broken }), PIPELINE_ERRORS.unusable).message, /line 10: segment design: type must be one of/);
});

test('a stale version gets the conflict shape of the projects', () => {
  const { service } = setup();
  service.create(OWNER, { text: TEXT });
  service.update(AGENT, 'demo', { text: TEXT.replace('Demo', 'Demo 2'), version: 1 });
  const conflict = refused(() => service.update(OWNER, 'demo', { text: TEXT.replace('Demo', 'Demo 3'), version: 1 }), PIPELINE_ERRORS.conflict);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.message, 'the pipeline changed since version 1 (now 2): changed by session conv-1 on relay "relay A" at 2026-12-01T08:00:02.000Z; re-read and retry if still valid');
  assert.deepEqual(conflict.details, {
    pipelineId: 'ppl_0001',
    state: 'draft',
    version: 2,
    by: { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1', calledAs: 'conv-1b', relayName: 'relay A' },
    at: '2026-12-01T08:00:02.000Z',
  });
  assert.deepEqual(conflict.toJSON(), { code: 'PIPELINE_CONFLICT', status: 409, message: conflict.message, details: conflict.details });
  // Nothing was written; the right version goes through; the owner's change reads "the owner".
  assert.equal(service.read('demo').title, 'Demo 2');
  service.update(OWNER, 'demo', { text: TEXT.replace('Demo', 'Demo 3'), version: 2 });
  assert.match(refused(() => service.remove(AGENT, 'demo', { version: 2 }), PIPELINE_ERRORS.conflict).message, /\(now 3\): changed by the owner at /);
  assert.match(refused(() => service.revert(AGENT, 'demo', { rev: 1, version: 1 }), PIPELINE_ERRORS.conflict).message, /since version 1/);
  refused(() => service.update(OWNER, 'demo', { text: TEXT, version: 'three' }), PIPELINE_ERRORS.invalid);
  // Without a version the write is not checked.
  assert.equal(service.update(OWNER, 'demo', { text: TEXT }).version, 4);
});

test('delete is soft and a revision; the key is free again', () => {
  const { db, service, changes } = setup();
  service.create(OWNER, { text: TEXT });
  const gone = service.remove(AGENT, 'demo', { version: 1, note: 'not needed' });
  assert.deepEqual([gone.version, gone.rev, gone.key], [2, 2, 'demo']);
  assert.deepEqual(changes.at(-1), { pipelineId: 'ppl_0001', key: 'demo', version: 2, action: 'delete' });
  assert.deepEqual(service.list(), []);
  assert.deepEqual(service.list({ deleted: true }).map((item) => [item.id, item.deletedAt]), [['ppl_0001', '2026-12-01T08:00:02.000Z']]);
  const error = refused(() => service.read('demo'), PIPELINE_ERRORS.deleted);
  assert.deepEqual([error.status, error.details], [410, { pipelineId: 'ppl_0001', key: 'demo', deletedAt: '2026-12-01T08:00:02.000Z' }]);
  refused(() => service.read('ppl_0001'), PIPELINE_ERRORS.deleted);
  refused(() => service.update(OWNER, 'demo', { text: TEXT }), PIPELINE_ERRORS.deleted);
  refused(() => service.remove(OWNER, 'ppl_0001'), PIPELINE_ERRORS.deleted);
  refused(() => service.revert(OWNER, 'ppl_0001', { rev: 1 }), PIPELINE_ERRORS.deleted);
  // The row and its history stay readable for who asks for them.
  assert.equal(service.read('ppl_0001', { deleted: true }).text, TEXT);
  const last = service.revision('ppl_0001', 2);
  assert.deepEqual({ action: last.action, note: last.note, text: last.text, diff: last.diff, actor: last.actor.conversationId }, { action: 'delete', note: 'not needed', text: TEXT, diff: '', actor: 'conv-1' });
  assert.deepEqual(service.revisions('demo').revisions.map((entry) => entry.action), ['delete', 'create']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pipelines').get().n, 1);
  // The key can be used by a new pipeline, which is another one.
  const again = service.create(OWNER, { text: TEXT });
  assert.deepEqual([again.pipelineId, again.version], ['ppl_0002', 1]);
  assert.equal(service.read('demo').id, 'ppl_0002');
  assert.equal(service.read('ppl_0001', { deleted: true }).deletedAt, '2026-12-01T08:00:02.000Z');
});

test('revert: a new revision whose text is the old one', () => {
  const { service, changes } = setup();
  service.create(OWNER, { text: TEXT });
  const second = TEXT.replace('Draw {{inputs.id}}.', 'Draw it twice.');
  service.update(OWNER, 'demo', { text: second });
  service.update(OWNER, 'demo', { text: second.replace('title: Demo', 'title: Third') });
  const back = service.revert(AGENT, 'demo', { rev: 1, version: 3 });
  assert.deepEqual([back.version, back.rev], [4, 4]);
  assert.deepEqual(changes.at(-1), { pipelineId: 'ppl_0001', key: 'demo', version: 4, action: 'revert' });
  assert.equal(service.read('demo').text, TEXT);
  assert.equal(service.read('demo').title, 'Demo');
  const fourth = service.revision('demo', 4);
  assert.deepEqual({ action: fourth.action, note: fourth.note, text: fourth.text }, { action: 'revert', note: 'Reverted to revision 1', text: TEXT });
  assert.ok(fourth.diff.includes('-title: Third\n+title: Demo\n') && fourth.diff.includes('-Draw it twice.\n+Draw {{inputs.id}}.\n'));
  // The old revisions are untouched, and a revert can be reverted.
  assert.equal(service.revision('demo', 3).text, second.replace('title: Demo', 'title: Third'));
  assert.equal(service.revert(OWNER, 'demo', { rev: 3, note: 'no, the third' }).version, 5);
  assert.equal(service.revision('demo', 5).note, 'no, the third');
  assert.equal(service.read('demo').title, 'Third');
  // To the text it has already: nothing to do.
  assert.equal(service.revert(OWNER, 'demo', { rev: 5 }).unchanged, true);
  refused(() => service.revert(OWNER, 'demo', { rev: 9 }), PIPELINE_ERRORS.revisionNotFound);
  refused(() => service.revert(OWNER, 'demo', { rev: 'first' }), PIPELINE_ERRORS.invalid);
  refused(() => service.revert(OWNER, 'demo', {}), PIPELINE_ERRORS.invalid);
  // An active pipeline is not reverted to a text with problems, unless it becomes a draft with it.
  service.update(OWNER, 'demo', { text: MISWIRED });
  service.update(OWNER, 'demo', { text: TEXT, state: 'active' });
  refused(() => service.revert(OWNER, 'demo', { rev: 6 }), PIPELINE_ERRORS.unusable);
  assert.equal(service.revert(OWNER, 'demo', { rev: 6, state: 'draft' }).state, 'draft');
});

test('revisions are append-only in the repository', () => {
  for (const [name, sql] of Object.entries(PIPELINE_SQL)) {
    if (/pipeline_revisions/.test(sql)) assert.match(sql.trim(), /^(SELECT|INSERT)\b/, name);
    assert.doesNotMatch(sql, /\bDELETE\b/i, name);
  }
});

// -- the repo mirror ----------------------------------------------------------

function mirrorSetup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-mirror-')));
  fs.mkdirSync(path.join(root, 'repo'));
  const context = setup({ mirrorRoot: root });
  const file = path.join(root, 'repo', 'pipelines', 'demo.pipeline.md');
  const text = TEXT.replace('version: 1', 'version: 1\nexecutor: { cwd: repo }\nmirror: pipelines/demo.pipeline.md');
  return { ...context, root, file, text, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('mirror: a mirrorRoot getter is read at each save, so a pipeline folder set later applies without a restart', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-mirror-')));
  try {
    for (const dir of ['repo', path.join('pipelines', 'repo')]) fs.mkdirSync(path.join(root, dir), { recursive: true });
    let current = root;
    const { service } = setup({ mirrorRoot: () => current });
    const text = TEXT.replace('version: 1', 'version: 1\nexecutor: { cwd: repo }\nmirror: demo.pipeline.md');
    service.create(OWNER, { text });
    assert.equal(fs.readFileSync(path.join(root, 'repo', 'demo.pipeline.md'), 'utf8'), text);
    current = { root: path.join(root, 'pipelines'), kind: 'pipeline', workspace: root };
    const next = text.replace('title: Demo', 'title: Moved');
    assert.equal(service.update(OWNER, 'demo', { text: next }).mirror.warning, null);
    assert.equal(fs.readFileSync(path.join(root, 'pipelines', 'repo', 'demo.pipeline.md'), 'utf8'), next, 'written under the pipeline folder now');
    assert.equal(fs.readFileSync(path.join(root, 'repo', 'demo.pipeline.md'), 'utf8'), text, 'the old file is left alone');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mirror: every saved revision is written to the file in the pipeline\'s cwd', () => {
  const { service, file, text, done } = mirrorSetup();
  try {
    const made = service.create(OWNER, { text });
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(made.mirror, { path: 'pipelines/demo.pipeline.md', sha256: hashMirrorText(text), writtenAt: '2026-12-01T08:00:01.000Z', rev: 1, warning: null });
    assert.deepEqual(service.read('demo').mirror, made.mirror);

    const next = text.replace('title: Demo', 'title: Mirrored');
    const saved = service.update(OWNER, 'demo', { text: next });
    assert.equal(fs.readFileSync(file, 'utf8'), next);
    assert.deepEqual([saved.mirror.sha256, saved.mirror.rev, saved.mirror.warning], [hashMirrorText(next), 2, null]);
    // No temporary file is left beside it.
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['demo.pipeline.md']);

    // A checkout that turned the line ends into CRLF is not a change.
    fs.writeFileSync(file, next.replaceAll('\n', '\r\n'));
    assert.equal(service.checkMirror('demo').mirror.warning, null);
    const third = next.replace('title: Mirrored', 'title: Third');
    assert.equal(service.update(OWNER, 'demo', { text: third }).mirror.warning, null);
    assert.equal(fs.readFileSync(file, 'utf8'), third);

    // The file went missing: the next save writes it again.
    fs.rmSync(file);
    service.update(OWNER, 'demo', { state: 'active' });
    assert.equal(fs.readFileSync(file, 'utf8'), third);

    // Deleting the pipeline leaves the file alone; the mirror line taken out forgets the state.
    const { service: other, file: otherFile, text: otherText, done: otherDone } = mirrorSetup();
    try {
      other.create(OWNER, { text: otherText });
      other.update(OWNER, 'demo', { text: otherText.replace('mirror: pipelines/demo.pipeline.md\n', '') });
      assert.equal(other.read('demo').mirror, null);
      assert.equal(fs.readFileSync(otherFile, 'utf8'), otherText);
    } finally {
      otherDone();
    }
    service.remove(OWNER, 'demo');
    assert.equal(fs.readFileSync(file, 'utf8'), third);
  } finally {
    done();
  }
});

test('mirror: a file changed on disk is not overwritten; import it or overwrite it', () => {
  const { service, file, text, done } = mirrorSetup();
  try {
    service.create(OWNER, { text });
    const edited = text.replace('title: Demo', 'title: Edited in the repo');
    fs.writeFileSync(file, edited);

    // A read that looks at the file notices it; a save does not overwrite it.
    const seen = service.checkMirror('demo').mirror;
    assert.equal(seen.warning.code, 'mirror_changed');
    assert.match(seen.warning.message, /changed on disk since it was last written: import it as a new revision, or overwrite it/);
    assert.equal(seen.warning.diskSha256, hashMirrorText(edited));
    const own = text.replace('title: Demo', 'title: Edited in the relay');
    const saved = service.update(OWNER, 'demo', { text: own });
    assert.equal(saved.version, 2);
    assert.equal(saved.mirror.warning.code, 'mirror_changed');
    assert.equal(saved.mirror.sha256, hashMirrorText(text), 'the hash of the last write stays');
    assert.equal(fs.readFileSync(file, 'utf8'), edited);
    assert.equal(service.read('demo').mirror.warning.code, 'mirror_changed');

    // Import from file: a new revision from the file; the warning is gone.
    const imported = service.importMirror(AGENT, 'demo', { version: 2 });
    assert.deepEqual([imported.version, imported.mirror.warning, imported.mirror.sha256], [3, null, hashMirrorText(edited)]);
    assert.equal(service.read('demo').title, 'Edited in the repo');
    const third = service.revision('demo', 3);
    assert.deepEqual([third.action, third.note, third.actor.conversationId], ['import', 'Imported from the mirror file', 'conv-1']);
    assert.equal(fs.readFileSync(file, 'utf8'), edited);

    // Overwrite file: the pipeline's text replaces the file.
    fs.writeFileSync(file, 'something else entirely\n');
    assert.equal(service.update(OWNER, 'demo', { text: own }).mirror.warning.code, 'mirror_changed');
    // A stale editor (it read version 3) does not write the file.
    const stale = refused(() => service.overwriteMirror(OWNER, 'demo', { version: 3 }), PIPELINE_ERRORS.conflict);
    assert.equal(stale.details.version, 4);
    assert.equal(fs.readFileSync(file, 'utf8'), 'something else entirely\n');
    const forced = service.overwriteMirror(OWNER, 'demo', { version: 4 });
    assert.deepEqual([forced.version, forced.mirror.warning, forced.mirror.sha256], [4, null, hashMirrorText(own)]);
    assert.equal(fs.readFileSync(file, 'utf8'), own);
    assert.equal(service.revisions('demo').revisions.length, 4, 'overwriting the file is no revision');

    // A file on disk that does not read as a pipeline is not imported; nothing changes.
    fs.writeFileSync(file, 'not a pipeline\n');
    refused(() => service.importMirror(OWNER, 'demo'), PIPELINE_ERRORS.unusable);
    assert.equal(service.read('demo').version, 4);
    // A file equal to the text clears the warning without a revision.
    service.checkMirror('demo');
    fs.writeFileSync(file, own);
    const same = service.importMirror(OWNER, 'demo');
    assert.deepEqual([same.unchanged, same.version, same.mirror.warning], [true, 4, null]);
    fs.rmSync(file);
    assert.match(refused(() => service.importMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror).message, /no file at the mirror path/);
    refused(() => service.importMirror({ kind: 'cli' }, 'demo'), PIPELINE_ERRORS.readOnlyCaller);
    refused(() => service.overwriteMirror({ kind: 'cli' }, 'demo'), PIPELINE_ERRORS.readOnlyCaller);
  } finally {
    done();
  }
});

test('mirror: a file already at the path, and paths that cannot be used', () => {
  const { service, root, file, text, done } = mirrorSetup();
  try {
    // A file is there before the first write: it is kept, with the warning.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'an older file\n');
    const made = service.create(OWNER, { text });
    assert.equal(made.version, 1, 'the save itself goes through');
    assert.equal(made.mirror.warning.code, 'mirror_changed');
    assert.match(made.mirror.warning.message, /a file is already at the mirror path/);
    assert.equal(made.mirror.sha256, null);
    assert.equal(fs.readFileSync(file, 'utf8'), 'an older file\n');
    assert.equal(service.overwriteMirror(OWNER, 'demo').mirror.warning, null);
    assert.equal(fs.readFileSync(file, 'utf8'), text);

    // A cwd with placeholders names no folder; a cwd that is not there cannot be written to.
    const placeholder = service.update(OWNER, 'demo', { text: text.replace('cwd: repo', 'cwd: "characters/{{inputs.id}}"') });
    assert.equal(placeholder.mirror.warning.code, 'mirror_no_cwd');
    const missing = service.update(OWNER, 'demo', { text: text.replace('cwd: repo', 'cwd: gone') });
    assert.equal(missing.mirror.warning.code, 'mirror_cwd_missing');
    assert.equal(fs.existsSync(path.join(root, 'gone')), false);
    assert.match(refused(() => service.overwriteMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror).message, /cwd is not a folder/);
    assert.match(refused(() => service.importMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror).message, /cwd is not a folder/);
    // An absolute cwd is taken as it is; without a cwd the root is the folder.
    const absolute = service.update(OWNER, 'demo', { text: text.replace('cwd: repo', `cwd: ${JSON.stringify(path.join(root, 'repo'))}`).replace('title: Demo', 'title: Absolute') });
    assert.equal(absolute.mirror.warning, null);
    assert.match(fs.readFileSync(file, 'utf8'), /title: Absolute/);
    const rootless = service.update(OWNER, 'demo', { text: text.replace('executor: { cwd: repo }\n', '') });
    assert.equal(rootless.mirror.warning, null);
    assert.equal(fs.readFileSync(path.join(root, 'pipelines', 'demo.pipeline.md'), 'utf8'), service.read('demo').text);
    // A path that leaves the folder never reaches the disk: the text is refused.
    refused(() => service.update(OWNER, 'demo', { text: text.replace('mirror: pipelines/demo.pipeline.md', 'mirror: ../escape.md') }), PIPELINE_ERRORS.unusable);
    // A pipeline without a mirror line has no file to overwrite.
    service.update(OWNER, 'demo', { text: TEXT });
    assert.match(refused(() => service.overwriteMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror).message, /has no mirror path/);
    assert.match(refused(() => service.importMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror).message, /has no mirror path/);
  } finally {
    done();
  }
});

test('mirror: without a root a relative cwd cannot be resolved', () => {
  const { service } = setup();
  const text = TEXT.replace('version: 1', 'version: 1\nexecutor: { cwd: repo }\nmirror: pipelines/demo.pipeline.md');
  const made = service.create(OWNER, { text });
  assert.equal(made.version, 1);
  assert.equal(made.mirror.warning.code, 'mirror_no_cwd');
  assert.equal(made.mirror.sha256, null);
});

test('mirror: a link out of the cwd is refused', { skip: process.platform === 'win32' ? 'making a link needs a privilege on Windows' : false }, () => {
  const { service, root, text, done } = mirrorSetup();
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-outside-'));
    try {
      fs.symlinkSync(outside, path.join(root, 'repo', 'pipelines'));
      const made = service.create(OWNER, { text });
      assert.equal(made.mirror.warning.code, 'mirror_outside');
      assert.deepEqual(fs.readdirSync(outside), []);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    done();
  }
});

// -- worst-case patterns at the caps -------------------------------------------------

const elapsed = (fn) => {
  const started = performance.now();
  const value = fn();
  return { value, ms: performance.now() - started };
};

test('an author\'s pattern never blocks the relay: refused when saved, its problems stored, not checked again', () => {
  const { service, db } = setup();
  const redos = lines('---', 'pipeline: redos', 'inputs:', `  - { name: x, type: text, default: "${'a'.repeat(25)}!", constraints: { pattern: "^(a+)+$" } }`, '---', '');
  const made = elapsed(() => service.create(OWNER, { text: redos }));
  assert.ok(made.ms < 1000, `create took ${made.ms} ms`);
  const read = elapsed(() => service.read('redos'));
  assert.ok(read.ms < 1000, `read took ${read.ms} ms`);
  assert.equal(read.value.usable, false);
  assert.deepEqual(read.value.problems.map((problem) => [problem.line, problem.code]), [[4, 'port_constraint']]);
  assert.match(read.value.problems[0].message, /pattern is not allowed: a repeated part holds a repeat/);
  assert.deepEqual(service.list().map((item) => [item.key, item.problemCount]), [['redos', 1]]);
  // Active refuses it with its line.
  assert.match(refused(() => service.update(OWNER, 'redos', { state: 'active' }), PIPELINE_ERRORS.unusable).message, /^an active pipeline must be free of problems: line 4: /);
  // Reading and listing use what was stored when the text was saved.
  db.prepare('UPDATE pipelines SET problems_json = ?').run(JSON.stringify([{ line: 1, code: 'stored', message: 'as stored' }]));
  assert.deepEqual(service.read('redos').problems, [{ line: 1, code: 'stored', message: 'as stored' }]);
  assert.deepEqual(service.list().map((item) => item.problemCount), [1]);
});

test('a pattern whose parts share a character beyond ASCII is refused too, and fast', () => {
  // The checker's round-2 cases: classes that overlap only on Ā, with Ā×27 + '!' as the value.
  const { service } = setup();
  const value = `${'Ā'.repeat(27)}!`;
  for (const [key, pattern, reason] of [
    ['alt', '^(?:[aĀ]|[bĀ])+$', /alternatives that can start with the same character inside a repeated part/],
    ['seq', '^[aĀ]*[bĀ]*[cĀ]*[dĀ]*[eĀ]*[fĀ]*$', /two repeats can take the same characters one after the other .*; make the repeats not overlap, e\.g\. \[\^@\.\]\+ instead of \[\^@\]\+/],
  ]) {
    const text = lines('---', `pipeline: ${key}`, 'inputs:', `  - { name: x, type: text, default: "${value}", constraints: { pattern: "${pattern}" } }`, '---', '');
    const made = elapsed(() => service.create(OWNER, { text }));
    assert.ok(made.ms < 1000, `create took ${made.ms} ms`);
    const read = service.read(key);
    assert.deepEqual(read.problems.map((problem) => [problem.line, problem.code]), [[4, 'port_constraint']], key);
    assert.match(read.problems[0].message, reason);
    const active = elapsed(() => refused(() => service.update(OWNER, key, { state: 'active' }), PIPELINE_ERRORS.unusable));
    assert.ok(active.ms < 1000, `update took ${active.ms} ms`);
    assert.match(active.value.message, /^an active pipeline must be free of problems: line 4: /);
  }
});

test('one pair of overlapping repeats is allowed: create measured on the worst value at the cap; two pairs are refused with the port and line', (t) => {
  // Times are reported, not asserted: they depend on the machine.
  const { service } = setup();
  const portLine = (key, pattern, value) => lines('---', `pipeline: ${key}`, 'inputs:', `  - { name: x, type: text, default: '${value}', constraints: { pattern: '${pattern}' } }`, '---', '');
  const n = 4096;
  const worst = [
    ['digits', '^\\d+\\d+$', `${'1'.repeat(n - 1)}x`],
    ['email', '^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$', `a@${'a.'.repeat(n / 2 - 2)}!`],
    ['foo', '^.*foo.*x$', `${'foo'.repeat((n - 1) / 3)}y`],
    ['at', '^\\S+@\\S+$', `${'@'.repeat(n - 1)} `],
    ['dots', '^[^@]+\\.[^@]+$', `${'.'.repeat(n - 1)}@`],
    ['groups', '^(?:a|a)(?:a|a)\\d+\\d+$', `aa${'1'.repeat(n - 3)}x`],
    ['loose', '\\d+-\\d+', '1'.repeat(n)],
  ];
  for (const [key, pattern, value] of worst) {
    assert.ok(value.length <= n, key);
    const started = performance.now();
    service.create(OWNER, { text: portLine(key, pattern, value) });
    const ms = performance.now() - started;
    const { problems } = service.read(key);
    // The default is checked against the pattern and does not fit it: the pattern itself is allowed.
    assert.deepEqual(problems.map((problem) => problem.line), [4], `${key}: ${JSON.stringify(problems)}`);
    assert.match(problems[0].message, /must match/, key);
    assert.doesNotMatch(problems[0].message, /pattern is not allowed/, key);
    t.diagnostic(`create ${key} (${pattern}) with a ${value.length}-character default: ${ms.toFixed(1)} ms`);
  }
  // Two pairs: refused where written, with the port and its line, and the value is never run.
  for (const [key, pattern, value] of [
    ['twopairs', '^\\S+@\\S+\\.\\S+$', `${'@'.repeat(2047)}${'.'.repeat(2048)} `],
    ['unanchored', 'a.*b.*c', 'ab'.repeat(n / 2)],
  ]) {
    service.create(OWNER, { text: portLine(key, pattern, value) });
    const { problems } = service.read(key);
    assert.deepEqual(problems.map((problem) => [problem.line, problem.code]), [[4, 'port_constraint']], key);
    assert.match(problems[0].message, /\bx\b.*pattern is not allowed: two repeats can take the same characters one after the other in more than one place/, key);
    assert.match(refused(() => service.update(OWNER, key, { state: 'active' }), PIPELINE_ERRORS.unusable).message, /^an active pipeline must be free of problems: line 4: /);
  }
});

test('problems stored under older checks are found again when read, stored on the next save; active always checks afresh', () => {
  const { service, db } = setup();
  const stored = (key) => db.prepare('SELECT problems_json, problems_version FROM pipelines WHERE key = ?').get(key);
  const safe = lines('---', 'pipeline: safe', 'inputs:', '  - { name: x, type: text, constraints: { pattern: "^[a-z]+$" } }', '---', '');
  const unsafe = lines('---', 'pipeline: unsafe', 'inputs:', '  - { name: x, type: text, constraints: { pattern: "^(?:[aĀ]|[bĀ])+$" } }', '---', '');
  service.create(OWNER, { text: safe });
  service.create(OWNER, { text: unsafe });
  assert.deepEqual(stored('safe'), { problems_json: '[]', problems_version: PIPELINE_CHECKS_VERSION });
  // An older checker reported a problem the current one does not, and missed one the current one finds.
  const old = PIPELINE_CHECKS_VERSION - 1;
  const gone = JSON.stringify([{ line: 4, code: 'port_constraint', message: 'an old finding' }]);
  db.prepare('UPDATE pipelines SET problems_json = ?, problems_version = ? WHERE key = ?').run(gone, old, 'safe');
  db.prepare('UPDATE pipelines SET problems_json = ?, problems_version = ? WHERE key = ?').run('[]', old, 'unsafe');
  const safeRead = service.read('safe');
  assert.deepEqual([safeRead.problems, safeRead.usable], [[], true]);
  const unsafeRead = service.read('unsafe');
  assert.deepEqual(unsafeRead.problems.map((problem) => [problem.line, problem.code]), [[4, 'port_constraint']]);
  assert.equal(unsafeRead.usable, false);
  assert.deepEqual(service.list().map((item) => [item.key, item.problemCount]), [['safe', 0], ['unsafe', 1]]);
  // Reading and listing wrote nothing.
  assert.deepEqual(stored('safe'), { problems_json: gone, problems_version: old });
  assert.deepEqual(stored('unsafe'), { problems_json: '[]', problems_version: old });
  // A save of the same text stores the current result, without a new revision.
  const same = service.update(OWNER, 'unsafe', { text: unsafe });
  assert.equal(same.unchanged, true);
  assert.equal(stored('unsafe').problems_version, PIPELINE_CHECKS_VERSION);
  assert.deepEqual(JSON.parse(stored('unsafe').problems_json).map((problem) => problem.code), ['port_constraint']);
  // Turning it active checks the text again, whatever is stored, at the current version too.
  db.prepare('UPDATE pipelines SET problems_json = ? WHERE key = ?').run('[]', 'unsafe');
  assert.match(refused(() => service.update(OWNER, 'unsafe', { state: 'active' }), PIPELINE_ERRORS.unusable).message, /^an active pipeline must be free of problems: line 4: .*pattern is not allowed/);
  assert.equal(service.update(OWNER, 'safe', { state: 'active' }).state, 'active');
  assert.deepEqual(stored('safe'), { problems_json: '[]', problems_version: PIPELINE_CHECKS_VERSION });
});

// Checks version 8 built executor.tools decision and rotate_after_tokens:
// a row stored under version 7 with "not built yet" for them is checked again
// when read and loses those problems.
test('checks version 8: property_not_built stored under version 7 is gone when read; the same at the current version is taken as stored', () => {
  const { service, db } = setup();
  const text = lines(
    '---',
    'pipeline: tooled',
    'executor: { provider: claude, tools: decision }',
    'segments:',
    '  a: { type: agent, executor: { kind: spawned, rotate_after_tokens: 20000 } }',
    '---',
    '',
    '## a',
    '',
    'Draw it.',
    '',
  );
  service.create(OWNER, { text });
  const row = () => db.prepare('SELECT problems_json, problems_version FROM pipelines WHERE key = ?').get('tooled');
  assert.deepEqual(row(), { problems_json: '[]', problems_version: PIPELINE_CHECKS_VERSION });
  const stale = JSON.stringify([
    { line: 3, code: 'property_not_built', message: 'executor.tools: decision is not built yet (S3.7)', path: ['executor', 'tools'] },
    { line: 5, code: 'property_not_built', message: 'segment a: executor.rotate_after_tokens is not built yet (S3.7)', path: ['segments', 'a', 'executor', 'rotate_after_tokens'] },
  ]);
  const storeStale = (version) => db.prepare('UPDATE pipelines SET problems_json = ?, problems_version = ? WHERE key = ?').run(stale, version, 'tooled');
  storeStale(7);
  const fresh = service.read('tooled');
  assert.deepEqual([fresh.problems, fresh.usable], [[], true]);
  assert.deepEqual(service.list().map((item) => [item.key, item.problemCount]), [['tooled', 0]]);
  storeStale(PIPELINE_CHECKS_VERSION);
  const kept = service.read('tooled');
  assert.deepEqual(kept.problems.map((problem) => [problem.line, problem.code]), [[3, 'property_not_built'], [5, 'property_not_built']]);
  assert.equal(kept.usable, false);
});

// Checks version 11 added the resources and pick segment types: a row stored
// under version 10 with "type must be one of" for them is checked again when
// read and loses those problems.
test('checks version 11: segment_type for resources and pick stored under version 10 is gone when read; the same at the current version is taken as stored', () => {
  const { service, db } = setup();
  const text = lines(
    '---',
    'pipeline: chooser',
    'segments:',
    '  here: { type: resources, min_mem_mb: 1000 }',
    '  choose: { type: pick, inputs: { this-relay: here.all }, order_by: mem_avail_mb desc }',
    '---',
    '',
  );
  service.create(OWNER, { text });
  const row = () => db.prepare('SELECT problems_json, problems_version FROM pipelines WHERE key = ?').get('chooser');
  assert.deepEqual(row(), { problems_json: '[]', problems_version: PIPELINE_CHECKS_VERSION });
  const old = 'agent, script, image, check, owner_gate, branch, http, fanout, join, pipeline, wait_control';
  const stale = JSON.stringify([
    { line: 4, code: 'segment_type', message: `segment here: type must be one of ${old}` },
    { line: 5, code: 'segment_type', message: `segment choose: type must be one of ${old}` },
  ]);
  const storeStale = (version) => db.prepare('UPDATE pipelines SET problems_json = ?, problems_version = ? WHERE key = ?').run(stale, version, 'chooser');
  storeStale(10);
  const fresh = service.read('chooser');
  assert.deepEqual([fresh.problems, fresh.usable], [[], true]);
  assert.deepEqual(service.list().map((item) => [item.key, item.problemCount]), [['chooser', 0]]);
  storeStale(PIPELINE_CHECKS_VERSION);
  const kept = service.read('chooser');
  assert.deepEqual(kept.problems.map((problem) => [problem.line, problem.code]), [[4, 'segment_type'], [5, 'segment_type']]);
  assert.equal(kept.usable, false);
});

test('property problems are kept on a draft, in the order of the file, and refuse active with their line', () => {
  const { service } = setup();
  const text = lines(
    '---',
    'pipeline: props',
    'run: { parallel: 0 }',
    'segments:',
    '  a:',
    '    type: script',
    '  b:',
    '    type: agent',
    '    colour: blue',
    '---',
    '',
  );
  const made = service.create(OWNER, { text });
  assert.equal(made.state, 'draft');
  const read = service.read('props');
  assert.deepEqual(read.problems.map((problem) => [problem.line, problem.code]), [[3, 'property_value'], [5, 'property_missing'], [9, 'property_unknown']]);
  assert.match(read.problems[1].message, /^segment a: script or command is required/);
  assert.equal(read.usable, false);
  assert.deepEqual(service.list().map((item) => [item.key, item.problemCount]), [['props', 3]]);
  const error = refused(() => service.update(OWNER, 'props', { state: 'active' }), PIPELINE_ERRORS.unusable);
  assert.equal(error.status, 422);
  assert.match(error.message, /^an active pipeline must be free of problems: line 3: run\.parallel must be a whole number, 1 or more \(and 2 more\); save it as a draft/);
  assert.deepEqual(error.details.problems.map((problem) => problem.line), [3, 5, 9]);
  assert.equal(service.read('props').state, 'draft');
  assert.match(refused(() => service.create(OWNER, { text: text.replace('props', 'props2'), state: 'active' }), PIPELINE_ERRORS.unusable).message, /: line 3: /);
});

test('a header nested too deep is refused with its line, never as an internal error', () => {
  const { service } = setup();
  for (const nested of [`x: ${'['.repeat(8192)}${']'.repeat(8192)}`, `x: ${'{ a: '.repeat(8192)}1${' }'.repeat(8192)}`, `deep:\n  ${'- '.repeat(4096)}1`]) {
    const text = `---\npipeline: deep\n${nested}\n---\n`;
    const error = refused(() => service.create(OWNER, { text }), PIPELINE_ERRORS.unusable);
    assert.match(error.message, /^the pipeline file cannot be read: line [34]: .*nest deeper than 64 levels/);
    assert.equal(error.status, 422);
  }
  // A model nested too deep cannot be written.
  service.create(OWNER, { text: TEXT });
  const { model } = service.read('demo');
  let deep = 1;
  for (let i = 0; i < 100; i += 1) deep = [deep];
  model.limits = { deep };
  assert.match(refused(() => service.update(OWNER, 'demo', { model }), PIPELINE_ERRORS.invalid).message, /^the model cannot be written: .*nest deeper than 64 levels/);
  // The size check comes first: a text over the limit is refused before it is read.
  const huge = elapsed(() => refused(() => service.create(OWNER, { text: `---\npipeline: p\nx: ${'['.repeat(140_000)}${']'.repeat(140_000)}\n---\n` }), PIPELINE_ERRORS.tooLong));
  assert.ok(huge.ms < 1000, `${huge.ms} ms`);
});

test('the size limit counts UTF-8 bytes', () => {
  const { service } = setup();
  const filler = (count, char) => `${TEXT}${char.repeat(count)}\n`;
  const room = PIPELINE_LIMITS.text - Buffer.byteLength(TEXT, 'utf8') - 1;
  assert.equal(service.create(OWNER, { text: filler(room, 'x') }).version, 1, 'a text of exactly the limit is taken');
  // Fewer characters than the limit, but three bytes each.
  const euro = filler(Math.ceil(room / 3) + 1, '€');
  assert.ok(euro.length < PIPELINE_LIMITS.text);
  const error = refused(() => service.update(OWNER, 'demo', { text: euro }), PIPELINE_ERRORS.tooLong);
  assert.equal(error.message, `the pipeline file is larger than ${PIPELINE_LIMITS.text} bytes`);
});

test('update with a model never loses a prompt: a part that would not read back is refused', () => {
  const two = lines('---', 'pipeline: two', 'segments:', '  a:', '    type: agent', '  b:', '    type: agent', '---', '', '## a', '', 'A', '', '## b', '', 'B', '');
  const { service } = setup();
  service.create(OWNER, { text: two });
  for (const prompt of ['Example:\n```\nnot closed', 'Intro\n\n## b\n\nmore of a']) {
    const { model } = service.read('two');
    model.segments.a.prompt = prompt;
    const error = refused(() => service.update(OWNER, 'two', { model }), PIPELINE_ERRORS.invalid);
    assert.match(error.message, /^the model cannot be written: the prompt of segment a cannot be written: /);
    assert.equal(error.status, 400);
    const stored = service.read('two');
    assert.deepEqual([stored.version, stored.model.segments.a.prompt, stored.model.segments.b.prompt], [1, 'A', 'B']);
  }
  // A closed fence with a heading inside reads back the same, so it is saved.
  const { model } = service.read('two');
  model.segments.a.prompt = 'Example:\n```\n## b\n```';
  assert.equal(service.update(OWNER, 'two', { model }).version, 2);
  assert.deepEqual([service.read('two').model.segments.a.prompt, service.read('two').model.segments.b.prompt], ['Example:\n```\n## b\n```', 'B']);
});

test('mirror: a path that is not a plain file is neither read nor replaced', () => {
  const { service, file, text, done } = mirrorSetup();
  try {
    fs.mkdirSync(file, { recursive: true });
    const made = service.create(OWNER, { text });
    assert.equal(made.mirror.warning.code, 'mirror_not_file');
    assert.ok(fs.statSync(file).isDirectory());
    assert.equal(refused(() => service.importMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror).details.warning.code, 'mirror_not_file');
    assert.equal(refused(() => service.overwriteMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror).details.warning.code, 'mirror_not_file');
  } finally {
    done();
  }
});

test('mirror: a link at the file\'s path is not followed, for reading or writing', { skip: process.platform === 'win32' ? 'making a link needs a privilege on Windows' : false }, () => {
  const { service, root, file, text, done } = mirrorSetup();
  try {
    const secret = path.join(root, 'secret.txt');
    fs.writeFileSync(secret, 'outside the cwd\n');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(secret, file);
    const made = service.create(OWNER, { text });
    assert.equal(made.mirror.warning.code, 'mirror_outside');
    const error = refused(() => service.importMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror);
    assert.equal(error.details.warning.code, 'mirror_outside');
    assert.doesNotMatch(JSON.stringify(error), /outside the cwd/);
    refused(() => service.overwriteMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'outside the cwd\n');
    assert.equal(service.read('demo').version, 1);
  } finally {
    done();
  }
});

test('mirror: a pipe at the file\'s path does not block a save', { skip: process.platform === 'win32' ? 'no named pipes in the file system on Windows' : false }, () => {
  const { service, file, text, done } = mirrorSetup();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    execFileSync('mkfifo', [file]);
    const made = elapsed(() => service.create(OWNER, { text }));
    assert.ok(made.ms < 5000, `${made.ms} ms`);
    assert.equal(made.value.mirror.warning.code, 'mirror_not_file');
    assert.equal(refused(() => service.importMirror(OWNER, 'demo'), PIPELINE_ERRORS.mirror).details.warning.code, 'mirror_not_file');
    assert.ok(fs.lstatSync(file).isFIFO());
  } finally {
    done();
  }
});

// -- calls --------------------------------------------------------------------

// A pipeline that may be called (outputs: []), calling the pipelines `calls`.
const callText = (key, ...calls) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'outputs: []',
  ...(calls.length ? ['segments:', ...calls.map((called) => `  call_${called}: { type: pipeline, pipeline: ${called} }`)] : []),
  '---',
  '',
);
const codesOf = (problems) => problems.map((problem) => problem.code);

test('calls: a child that turns draft or is deleted rewrites its callers\' problems; one in use is not deleted', () => {
  const { service, db } = setup();
  const stored = (key) => codesOf(JSON.parse(db.prepare('SELECT problems_json FROM pipelines WHERE key = ? AND deleted_at IS NULL').get(key).problems_json));
  service.create(OWNER, { text: callText('kid'), state: 'active' });
  const top = service.create(OWNER, { text: callText('top', 'kid'), state: 'active' });
  assert.equal(top.warnings, undefined);
  assert.deepEqual([service.read('top').problems, service.read('top').usable], [[], true]);

  // The child's save goes through; the active caller is named.
  const drafted = service.update(OWNER, 'kid', { state: 'draft' });
  assert.deepEqual(drafted.warnings.map((warning) => [warning.code, warning.key]), [['call_caller_broken', 'top']]);
  assert.deepEqual(stored('top'), ['call_child_draft']);
  assert.equal(service.read('top').usable, false);

  // An active pipeline calls it: not deleted, and nothing written.
  const busy = refused(() => service.remove(OWNER, 'kid'), PIPELINE_ERRORS.inUse);
  assert.equal(busy.status, 409);
  assert.deepEqual([busy.details.callers, busy.details.runs], [['top'], []]);
  assert.equal(service.read('kid').version, 2);
  // Nor can the caller be saved active while its child is a draft.
  assert.match(refused(() => service.update(OWNER, 'top', { text: callText('top', 'kid') + '\n' }), PIPELINE_ERRORS.unusable).message, /^an active pipeline must be free of problems: line 6: .*kid is a draft/);

  service.update(OWNER, 'top', { state: 'draft' });
  assert.equal(service.remove(OWNER, 'kid').warnings, undefined);
  assert.deepEqual(stored('top'), ['call_missing']);
  // A new pipeline with the key clears the caller's problem again.
  service.create(OWNER, { text: callText('kid'), state: 'active' });
  assert.deepEqual(stored('top'), []);
  assert.equal(service.update(OWNER, 'top', { state: 'active' }).state, 'active');

  // A rename moves the call away from the caller: it goes through, with the warning.
  const renamed = service.update(OWNER, 'kid', { text: callText('kid2') });
  assert.deepEqual(renamed.warnings.map((warning) => warning.key), ['top']);
  assert.deepEqual(stored('top'), ['call_missing']);
});

test('calls: an active save that closes a cycle is refused; a draft keeps the problem', () => {
  const { service, db } = setup();
  service.create(OWNER, { text: callText('a'), state: 'active' });
  service.create(OWNER, { text: callText('b', 'a'), state: 'active' });
  const cycle = refused(() => service.update(OWNER, 'a', { text: callText('a', 'b') }), PIPELINE_ERRORS.unusable);
  assert.deepEqual(codesOf(cycle.details.problems), ['call_cycle']);
  assert.equal(service.read('a').version, 1);
  const draft = service.update(OWNER, 'a', { text: callText('a', 'b'), state: 'draft' });
  assert.equal(draft.version, 2);
  assert.deepEqual(codesOf(service.read('a').problems), ['call_cycle']);
  assert.deepEqual(codesOf(JSON.parse(db.prepare('SELECT problems_json FROM pipelines WHERE key = ?').get('a').problems_json)), ['call_cycle']);
  // Activation checks again.
  refused(() => service.update(OWNER, 'a', { state: 'active' }), PIPELINE_ERRORS.unusable);
  // A new pipeline is checked the same way (calling itself, it is its own draft child too).
  assert.deepEqual(codesOf(refused(() => service.create(OWNER, { text: callText('c', 'c'), state: 'active' }), PIPELINE_ERRORS.unusable).details.problems), ['call_child_draft', 'call_cycle']);
});

test('calls: a revert that would close a cycle is refused', () => {
  const { service } = setup();
  service.create(OWNER, { text: callText('b'), state: 'active' });
  service.create(OWNER, { text: callText('a', 'b'), state: 'active' });
  service.update(OWNER, 'a', { text: callText('a') });
  service.update(OWNER, 'b', { text: callText('b', 'a') });
  const cycle = refused(() => service.revert(OWNER, 'a', { rev: 1 }), PIPELINE_ERRORS.unusable);
  assert.deepEqual(codesOf(cycle.details.problems), ['call_cycle']);
  assert.equal(service.read('a').version, 2);
});

test('calls: two saves on two connections; the call check runs inside the write, so the second sees the first', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-calls-'));
  const file = path.join(root, 'relay.db');
  const one = new Database(file);
  one.pragma('synchronous = OFF');
  applySchema(one);
  const two = new Database(file);
  try {
    let raced = false;
    let other = null;
    const repository = createPipelineRepository(one);
    // The first save reads its row before its transaction; the other connection saves then.
    const racing = {
      ...repository,
      pipelineByKey(key) {
        if (!raced && other) {
          raced = true;
          other.update(OWNER, 'b', { text: callText('b', 'a') });
        }
        return repository.pipelineByKey(key);
      },
    };
    let serial = 0;
    const make = (db, prefix, more = {}) => createPipelineService({
      db, selfRelayId: 'relay-a', randomId: (p) => `${p}${prefix}${String(serial += 1).padStart(4, '0')}`, logger: { warn() {} }, ...more,
    });
    const first = make(one, 'x', { repository: racing });
    other = make(two, 'y');
    other.create(OWNER, { text: callText('a'), state: 'active' });
    other.create(OWNER, { text: callText('b'), state: 'active' });
    // Checked before its transaction, a -> b is fine; inside it, b -> a is there.
    const cycle = refused(() => first.update(OWNER, 'a', { text: callText('a', 'b') }), PIPELINE_ERRORS.unusable);
    assert.equal(raced, true);
    assert.deepEqual(codesOf(cycle.details.problems), ['call_cycle']);
    assert.deepEqual([first.read('a').version, first.read('b').version], [1, 2]);
    assert.deepEqual(codesOf(first.read('b').problems), []);
  } finally {
    one.close();
    two.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('calls: problems stored under older checks keep their call problems when read; the next save checks them again', () => {
  const { service, db } = setup();
  const stored = (key) => db.prepare('SELECT problems_json, problems_version FROM pipelines WHERE key = ?').get(key);
  service.create(OWNER, { text: callText('kid') });
  service.create(OWNER, { text: callText('top', 'kid') });
  assert.deepEqual(codesOf(JSON.parse(stored('top').problems_json)), ['call_child_draft']);
  db.prepare('UPDATE pipelines SET problems_version = ? WHERE key = ?').run(PIPELINE_CHECKS_VERSION - 1, 'top');
  const read = service.read('top');
  assert.deepEqual([codesOf(read.problems), read.usable], [['call_child_draft'], false]);
  assert.deepEqual(service.list().map((item) => [item.key, item.problemCount]), [['kid', 0], ['top', 1]]);
  assert.equal(stored('top').problems_version, PIPELINE_CHECKS_VERSION - 1);
  // The same text saved again: stored at the current version, the call problem still there.
  assert.equal(service.update(OWNER, 'top', { text: callText('top', 'kid') }).unchanged, true);
  assert.equal(stored('top').problems_version, PIPELINE_CHECKS_VERSION);
  assert.deepEqual(codesOf(JSON.parse(stored('top').problems_json)), ['call_child_draft']);
});

test('calls: a model with a pipeline segment and outputs is written as a file without a loss', () => {
  const { service } = setup();
  service.create(OWNER, { text: lines('---', 'pipeline: kid', 'version: 1', 'inputs:', '  - { name: topic, type: text }', 'segments:', '  write: { type: agent, outputs: [{ name: draft, type: text }] }', 'outputs:', '  - { name: draft, type: text, from: write.draft }', '---', ''), state: 'active' });
  service.create(OWNER, { text: callText('top') });
  const model = service.read('top').model;
  model.inputs = [{ name: 'topic', type: 'text' }];
  model.segments = { call: { type: 'pipeline', pipeline: 'kid', inputs: { topic: 'inputs.topic' } } };
  model.outputs = [{ name: 'draft', type: 'text', from: 'call.draft' }];
  const saved = service.update(OWNER, 'top', { model, state: 'active' });
  assert.equal(saved.state, 'active');
  const read = service.read('top');
  assert.deepEqual([read.problems, read.usable], [[], true]);
  assert.deepEqual(read.model.segments.call, { type: 'pipeline', pipeline: 'kid', inputs: { topic: 'inputs.topic' } });
  assert.deepEqual(read.model.outputs, [{ name: 'draft', type: 'text', from: 'call.draft' }]);
  // Written over the text before: outputs stays where it was.
  assert.match(read.text, /^outputs: \[\{ name: draft, type: text, from: call\.draft \}\]$/m);
  assert.match(read.text, /^ {4}type: pipeline\n {4}pipeline: kid$/m);
});

test('calls: an output read from a route target is a warning of the save, not a problem', () => {
  const { service } = setup();
  const text = lines('---', 'pipeline: branched', 'version: 1',
    'inputs:', '  - { name: n, type: number }',
    'segments:',
    '  pick: { type: branch, inputs: { n: inputs.n }, when: [{ if: "n > 1", then: big }], else: small }',
    '  big: { type: agent, outputs: [{ name: r, type: text }] }',
    '  small: { type: agent }',
    'outputs:', '  - { name: r, type: text, from: big.r }',
    '---', '');
  const made = service.create(OWNER, { text, state: 'active' });
  assert.equal(made.state, 'active');
  assert.deepEqual(made.warnings.map((warning) => [warning.code, warning.line, warning.path.join('.')]), [['output_route_target', 11, 'outputs.0.from']]);
  assert.match(made.warnings[0].message, /^output r: big runs only when a route picks it; a run that skips it fails with "output r missing"$/);
  assert.deepEqual([service.read('branched').problems, service.read('branched').usable], [[], true]);
  const changed = service.update(OWNER, 'branched', { version: 1, text: text.replace('outputs:\n  - { name: r, type: text, from: big.r }', 'outputs: []') });
  assert.equal(changed.warnings, undefined);
});

test('placeholders: a misspelt root behind a default is a warning of the save (placeholder_name), not a problem', () => {
  const { service } = setup();
  const text = lines('---', 'pipeline: typo', 'version: 1',
    'segments:',
    '  a: { type: agent, outputs: [{ name: r, type: text }] }',
    '  b: { type: agent, inputs: { r: a.r } }',
    '---', '', '## b', '', 'Use {{ aa.r | default: "none" }} and {{ a.r }}.', '');
  const made = service.create(OWNER, { text, state: 'active' });
  assert.equal(made.state, 'active');
  assert.deepEqual(made.warnings.map((warning) => [warning.code, warning.path.join('.')]), [['placeholder_name', 'segments.b.prompt']]);
  assert.match(made.warnings[0].message, /^segment b, prompt: \{\{ aa\.r \}\} names no input, segment port or run field/);
  assert.ok(made.warnings[0].line > 0, JSON.stringify(made.warnings[0]));
  assert.deepEqual([service.read('typo').problems, service.read('typo').usable], [[], true]);
  assert.equal(service.update(OWNER, 'typo', { version: 1, text: text.replace('aa.r', 'a.r') }).warnings, undefined);
});

// Executor `mcp` (plan §3.6): the registry is read at save and on every read.
const MCP_TEXT = TEXT.replace('version: 1\n', 'version: 1\nexecutor:\n  provider: claude\n  mcp: [tracker]\n');

test('executor.mcp: a server not for pipelines refuses active and stays on a draft; one switched off later shows when read', () => {
  const servers = { tracker: { name: 'tracker', pipelines: true } };
  const registry = { get: (name) => servers[name] || null };
  const { service } = setup({ mcpServers: () => registry });
  servers.tracker.pipelines = false;
  const refusal = refused(() => service.create(OWNER, { text: MCP_TEXT, state: 'active' }), PIPELINE_ERRORS.unusable);
  assert.deepEqual(refusal.details.problems.map((problem) => [problem.line, problem.code, problem.path.join('.')]), [[8, 'mcp_not_for_pipelines', 'executor.mcp']]);
  assert.deepEqual(service.list(), []);

  servers.tracker.pipelines = true;
  const made = service.create(OWNER, { text: MCP_TEXT, state: 'active' });
  assert.equal(made.state, 'active');
  assert.deepEqual(service.read('demo').problems, []);
  // The owner switches "Pipelines may use this server" off: the stored pipeline shows it at once.
  servers.tracker.pipelines = false;
  const read = service.read('demo');
  assert.deepEqual(read.problems.map((problem) => [problem.line, problem.code]), [[8, 'mcp_not_for_pipelines']]);
  assert.equal(read.usable, false);
  assert.deepEqual(service.list().map((item) => item.problemCount), [1]);
  // And back on: gone again.
  servers.tracker.pipelines = true;
  assert.deepEqual(service.read('demo').problems, []);
});

test('executor.mcp: an unknown server and an item without tools are warnings of the save, never problems', () => {
  const registry = { get: () => null };
  const { service } = setup({ mcpServers: () => registry });
  const text = MCP_TEXT.replace('  provider: claude\n', '  provider: claude\n  tools: decision\n');
  const made = service.create(OWNER, { text, state: 'active' });
  assert.equal(made.state, 'active');
  assert.deepEqual((made.warnings || []).map((warning) => [warning.line, warning.code]), [[9, 'mcp_unknown'], [9, 'mcp_tools_unlisted']]);
  assert.deepEqual(service.read('demo').problems, []);
  // Without a registry: the shape alone.
  const plain = setup();
  assert.equal(plain.service.create(OWNER, { text: MCP_TEXT, state: 'active' }).state, 'active');
});

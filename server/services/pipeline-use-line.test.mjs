import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { JSDOM } from 'jsdom';

import { applySchema } from '../db-schema.mjs';
import { PIPELINE_PROPERTY_SCOPES, USE_LINE_MAX } from '../../shared/pipeline-properties.mjs';
import { validatePipelineText } from '../../shared/pipeline-format.mjs';
import { validateRemoteRelayToolInput } from '../../shared/remote-relay-contract.mjs';
import { pipelineSchema } from '../routes/pipeline-routes.mjs';
import { fieldHelp } from '../public/app/pipeline-help.mjs';
import { renderPropertiesPanel } from '../public/app/pipeline-properties-panel.mjs';
import { agentPrincipal, withPrincipal } from './relay-principal-test-harness.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createPipelineTool } from './pipeline-tool.mjs';

// The header's `use` line: one line of plain text for agents (when to run
// the pipeline, which inputs), at most 200 characters; list_pipelines and
// read_pipeline show it, the editor edits it.

const QUIET = { warn() {}, log() {} };
const USE = 'Run after a release is tagged; give the tag as inputs.tag.';
const file = (...header) => ['---', 'pipeline: notes', 'version: 1', ...header, 'inputs:', '  - { name: tag, type: text }', 'segments:', '  a: { type: agent, inputs: { tag: inputs.tag } }', '---', ''].join('\n');
const problemsOf = (text) => validatePipelineText(text).problems.filter((problem) => problem.path?.[0] === 'use').map((problem) => problem.message);

function args(action, input = {}) {
  const checked = validateRemoteRelayToolInput({ action, ...input });
  assert.ok(checked.ok, JSON.stringify(checked));
  return checked.args;
}

/** One relay's pipeline tool; `client` answers a paired relay "relay-b" when given. */
function makeRelay({ client = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('conv-a', 'conv-a', stamp, stamp);
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, requestApproval: async () => ({ approved: true, scope: 'session' }), logger: QUIET });
  const entry = { id: 'entry-relay-b', relayId: 'relay-b', name: 'relay-b', permission: 'full', epoch: 0 };
  const tool = createPipelineTool({
    parts,
    agentRights: () => ({ ensureRight: async () => ({ allowed: true }) }),
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    localTarget: async () => ({ name: 'relay-a' }),
    registry: { get: () => entry, resolve: async (query) => (query === 'relay-b' ? { relay: entry } : null), list: async () => [entry] },
    client,
    relayAccess: () => ({ open: true }),
    buildOrigin: async (ctx) => ({ conversationId: ctx.conversationId }),
    logger: QUIET,
  });
  const call = (action, input = {}) => tool.run({ conversationId: 'conv-a', action, args: args(action, input), req: withPrincipal({ body: {}, headers: {} }, agentPrincipal('conv-a')) });
  return { call, done: () => { parts.close(); db.close(); } };
}

test('the use line: one line of plain text, at most 200 characters; longer, multi-line, a placeholder or not text is a problem', () => {
  assert.deepEqual(PIPELINE_PROPERTY_SCOPES.pipeline.properties.use, { kind: 'text', maxLength: USE_LINE_MAX, plainLine: true });
  assert.equal(USE_LINE_MAX, 200);
  assert.deepEqual(problemsOf(file(`use: ${USE}`)), []);
  assert.equal(validatePipelineText(file(`use: ${USE}`)).model.use, USE);
  assert.deepEqual(problemsOf(file(`use: ${'x'.repeat(200)}`)), []);
  assert.deepEqual(problemsOf(file(`use: ${'x'.repeat(201)}`)), ['use is longer than 200 characters']);
  assert.deepEqual(problemsOf(file('use: |', '  line one', '  line two')), ['use must be one line']);
  assert.deepEqual(problemsOf(file('use: "one\\ntwo"')), ['use must be one line']);
  assert.deepEqual(problemsOf(file('use: Give {{ inputs.tag }}')), ['use is plain text: no {{...}} placeholders']);
  assert.deepEqual(problemsOf(file('use: 5')), ['use must be text']);
  assert.deepEqual(problemsOf(file()), [], 'it is optional');
  assert.match(fieldHelp('pipeline', 'use'), /agents/);
});

test('list_pipelines shows each pipeline\'s use line, read_pipeline too (compact and full); a pipeline without one has no use', async () => {
  const relay = makeRelay();
  try {
    assert.equal((await relay.call('update_pipeline', { create: true, text: file(`use: ${USE}`), state: 'active' })).status, 200);
    const plain = (await relay.call('update_pipeline', { create: true, text: file().replace('pipeline: notes', 'pipeline: plain'), state: 'active' }));
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    const listed = await relay.call('list_pipelines');
    assert.equal(listed.status, 200);
    const byKey = Object.fromEntries(listed.body.pipelines.map((entry) => [entry.key, entry]));
    assert.equal(byKey.notes.use, USE);
    assert.equal('use' in byKey.plain, false);
    for (const view of ['compact', 'full']) {
      const read = await relay.call('read_pipeline', { pipeline: 'notes', view });
      assert.equal(read.status, 200);
      assert.equal(read.body.pipeline.use, USE, view);
    }
    assert.equal('use' in (await relay.call('read_pipeline', { pipeline: 'plain', view: 'compact' })).body.pipeline, false);
  } finally {
    relay.done();
  }
});

test('a use line over 200 characters is a save problem: kept as a draft, never made active', async () => {
  const relay = makeRelay();
  try {
    const long = file(`use: ${'y'.repeat(USE_LINE_MAX + 1)}`);
    const active = await relay.call('update_pipeline', { create: true, text: long, state: 'active' });
    assert.notEqual(active.status, 200, 'a pipeline with problems is not made active');
    const draft = await relay.call('update_pipeline', { create: true, text: long });
    assert.equal(draft.status, 200, JSON.stringify(draft.body));
    const read = await relay.call('read_pipeline', { pipeline: 'notes', view: 'compact' });
    assert.deepEqual(read.body.problems.filter((problem) => problem.path?.[0] === 'use').map((problem) => problem.message), ['use is longer than 200 characters']);
  } finally {
    relay.done();
  }
});

test('a paired relay\'s list passes the use line through; an older one leaves it out', async () => {
  const answers = [
    { ok: true, pipelines: [{ id: 'pl_1', key: 'notes', title: '', state: 'active', paused: false, version: 1, use: USE }] },
    { ok: true, pipelines: [{ id: 'pl_1', key: 'notes', title: '', state: 'active', paused: false, version: 1 }] },
  ];
  const relay = makeRelay({ client: { request: async () => answers.shift() } });
  try {
    const listed = await relay.call('list_pipelines', { relay: 'relay-b' });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.pipelines[0].use, USE);
    const older = await relay.call('list_pipelines', { relay: 'relay-b' });
    assert.equal('use' in older.body.pipelines[0], false);
  } finally {
    relay.done();
  }
});

test('the editor shows the use line in the pipeline\'s properties and edits it; a placeholder is not taken', () => {
  const { window } = new JSDOM('<!doctype html><body></body>');
  const calls = [];
  const panel = renderPropertiesPanel(window.document, {
    model: { pipeline: 'notes', version: 1, use: USE, segments: {} },
    schema: JSON.parse(JSON.stringify(pipelineSchema())),
    selection: null,
    onChange: (path, value) => calls.push({ path, value }),
  });
  const field = panel.querySelector(`[data-path='${JSON.stringify(['use'])}']`);
  assert.ok(field, 'a use field');
  const input = field.querySelector('input');
  assert.equal(input.value, USE);
  assert.equal(input.maxLength, USE_LINE_MAX);
  input.value = 'Run it for each release tag.';
  input.dispatchEvent(new window.Event('change'));
  assert.deepEqual(calls, [{ path: ['use'], value: 'Run it for each release tag.' }]);
  input.value = 'Give {{ inputs.tag }}';
  input.dispatchEvent(new window.Event('change'));
  assert.equal(calls.length, 1, 'not taken');
  assert.match(field.textContent, /no \{\{\.\.\.\}\} placeholders/);
});

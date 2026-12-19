import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PIPELINE_GRANT_CHOICES, REMOTE_RELAY_ERROR_CODES as CODES, validateRemoteRelayToolInput } from '../../shared/remote-relay-contract.mjs';
import { CLI_AGENT_PRINCIPAL, asPeer, withPrincipal, agentPrincipal } from './relay-principal-test-harness.mjs';
import { RemoteRelayError } from './remote-relay-client.mjs';
import { failure } from './remote-relay-replies.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { pipelineGrantLevelsFor, pipelineScriptSegments } from './pipeline-grants.mjs';
import { PIPELINE_ERRORS } from './pipeline-service.mjs';
import { PIPELINE_RUN_ERRORS } from './pipeline-engine.mjs';
import { createPipelineTool, pairedPipelineGrantId } from './pipeline-tool.mjs';
import { scriptPaths } from './pipeline-script-runner.mjs';

// relay_tool's pipeline actions (S8.2, S8.3): the gates on this relay, the
// home side of the peer route, and a call from relay A to its paired relay B
// carried end to end through B's peer route.

const QUIET = { warn() {}, log() {} };
const CHAIN = [
  '---',
  'pipeline: chain',
  'version: 1',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: x, type: text }]',
  '  b:',
  '    type: agent',
  '    inputs: { x: a.x }',
  '---',
  '',
].join('\n');
const TITLED = CHAIN.replace('version: 1', 'version: 1\ntitle: Chain two');
// The same pipeline linked to a project (S10): a link, the same link with
// another title, the link to another milestone.
const LINKED = CHAIN.replace('version: 1', 'version: 1\nproject: { key: alpha }');
const LINKED_TITLED = LINKED.replace('version: 1', 'version: 1\ntitle: Chain linked');
const LINKED_RUNS = CHAIN.replace('version: 1', 'version: 1\nproject: { key: alpha, milestone: runs }');

function args(action, input = {}) {
  const checked = validateRemoteRelayToolInput({ action, ...input });
  assert.ok(checked.ok, JSON.stringify(checked));
  return checked.args;
}

/**
 * One relay: its database, pipeline parts and pipeline tool. `cards`: the
 * owner's pipeline cards (answered with `state.answer`); `rights`: the agent
 * right asks (allowed while `state.right`). `scripts`: a script part in place
 * of the relay's own; `dataDir` and `logSecrets` go to the relay's own;
 * `relays`: the relays its pipelines may call (pipeline-parts `relays`).
 */
function makeRelay({ relayId, name, conversations = ['conv-a', 'conv-b'], scripts = null, dataDir, logSecrets, relays = null, mirrorRoot = () => null }) {
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  for (const id of conversations) {
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, stamp, stamp);
  }
  const state = { answer: { approved: true, scope: 'session' }, right: true, access: true, inbound: true };
  const cards = [];
  const rights = [];
  const audits = [];
  const parts = createPipelineParts({
    db,
    selfRelayId: () => relayId,
    emit: () => {},
    mirrorRoot,
    requestApproval: async (request) => {
      cards.push(request);
      return state.answer;
    },
    dataDir,
    logSecrets,
    relays,
    logger: QUIET,
  });
  parts.engine().registerHandler('agent', { start() {}, onEvent() {}, cancel() {} });
  const agentRights = {
    async ensureRight(request) {
      rights.push(request);
      // `state.right`: true, false, or the rights the owner allows.
      const allowed = Array.isArray(state.right) ? state.right.includes(request.right) : state.right;
      return allowed ? { allowed: true, asked: true, scope: 'once' } : { allowed: false, code: CODES.agentRightRequired, error: 'The owner said no.' };
    },
  };
  const paired = new Map();
  const registry = {
    get: (id) => [...paired.values()].find((entry) => entry.id === id) || null,
    resolve: async (query) => {
      const entry = paired.get(String(query).toLowerCase());
      return entry ? { relay: entry } : null;
    },
    list: async () => [...paired.values()],
  };
  const client = { request: async () => { throw new Error('no client'); } };
  const tool = createPipelineTool({
    parts: scripts ? { ...parts, scripts: () => scripts } : parts,
    agentRights: () => agentRights,
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    consumeRateLimit: () => null,
    auditWrite: (entry) => audits.push(entry),
    localTarget: async () => ({ name }),
    registry,
    client,
    relayAccess: () => (state.access ? { open: true } : null),
    buildOrigin: async (ctx) => ({ conversationId: ctx.conversationId, relayName: name }),
    mapRemoteError: (error, relay) => failure(502, error.code, error.message, { relay: relay.name }),
    logger: QUIET,
  });
  const inbound = { inboundEnabled: () => state.inbound };
  const as = (conversationId) => withPrincipal({ body: {}, headers: {} }, agentPrincipal(conversationId));
  const call = (conversationId, action, input = {}, principal) => tool.run({
    conversationId,
    action,
    args: args(action, input),
    req: principal === undefined ? as(conversationId) : withPrincipal({ body: {}, headers: {} }, principal),
  });
  const done = () => {
    parts.close();
    db.close();
  };
  return { relayId, name, db, parts, tool, state, cards, rights, audits, paired, client, inbound, call, done };
}

/** Pairs `caller` with `home`: the caller's requests reach the home's peer route with the caller's key. */
function pair(caller, home, { permission = 'full' } = {}) {
  const homeEntry = { id: `entry-${home.name}`, relayId: home.relayId, name: home.name, permission, epoch: 0 };
  const callerEntry = { id: `entry-${caller.name}`, relayId: caller.relayId, name: caller.name, permission: 'full', epoch: 0 };
  caller.paired.set(home.name, homeEntry);
  home.paired.set(caller.name, callerEntry);
  const posts = [];
  caller.client.request = async (relay, method, path, { body, hops }) => {
    posts.push({ relay: relay.name, method, path, body, hops });
    if (home.state.offline) throw new RemoteRelayError(CODES.notFound, 'Not found', { status: 404 });
    const reply = await home.tool.peer({ req: asPeer({ body, headers: {} }, callerEntry), inbound: home.inbound });
    if (reply.status !== 200) {
      throw new RemoteRelayError(`${CODES.httpPrefix}${reply.status}`, reply.body.error, { status: reply.status, remoteError: reply.body.error, remoteBody: reply.body });
    }
    return reply.body;
  };
  return { posts, homeEntry, callerEntry };
}

async function stepOf(relay, runId, segment) {
  await relay.parts.engine().idle();
  return relay.db.prepare('SELECT id, state FROM pipeline_steps WHERE run_id = ? AND segment = ?').get(runId, segment);
}

// ─── On this relay ────────────────────────────────────────────────────────────

test('reading needs no writer; a write needs the session\'s own agent token', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const made = await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' });
    assert.equal(made.status, 200, JSON.stringify(made.body));

    const listed = await relay.call('conv-a', 'list_pipelines', {}, CLI_AGENT_PRINCIPAL);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.pipelines.map((entry) => entry.key), ['chain']);

    const cli = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 1, text: TITLED }, CLI_AGENT_PRINCIPAL);
    assert.equal(cli.status, 403);
    assert.equal(cli.body.code, PIPELINE_ERRORS.readOnlyCaller);

    // A token bound to another conversation writes for none but its own.
    const other = await relay.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'x' } }, agentPrincipal('conv-b'));
    assert.equal(other.status, 403);
    assert.equal(other.body.code, PIPELINE_ERRORS.readOnlyCaller);

    // The person is no agent: relay_tool's writes are the agents' alone.
    const person = await relay.call('conv-a', 'step_result', { run: 'r', step: 's', status: 'failed' }, null);
    assert.equal(person.status, 403);
    assert.equal(relay.cards.length, 0);
    assert.deepEqual(relay.audits.map((entry) => entry.outcome), ['ok', PIPELINE_ERRORS.readOnlyCaller, PIPELINE_ERRORS.readOnlyCaller, PIPELINE_ERRORS.readOnlyCaller]);
  } finally {
    relay.done();
  }
});

test('read_run full: a script step carries the end of its log here (logTail) or the relay that runs it (logWhere); the compact view and the other steps carry neither', async () => {
  const asked = [];
  const logs = new Map();
  const scripts = {
    async logTail(request) {
      asked.push(request);
      if (logs.get(request.stepId) === 'broken') throw new Error('disk gone');
      return logs.get(request.stepId) ?? null;
    },
  };
  const home = makeRelay({ relayId: 'relay-b', name: 'beta', scripts });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    assert.equal((await home.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' })).status, 200);
    const runId = (await home.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } })).body.run.id;
    const a = await stepOf(home, runId, 'a');
    const tail = { text: 'step 19\nstep 20', size: 4096, truncated: true };
    logs.set(a.id, { tail });

    const full = await home.call('conv-a', 'read_run', { run: runId });
    assert.equal(full.status, 200, JSON.stringify(full.body));
    const marked = (body) => body.steps.filter((step) => 'logTail' in step || 'logWhere' in step).map((step) => [step.id, step.logTail, step.logWhere]);
    assert.deepEqual(marked(full.body), [[a.id, tail, undefined]]);
    assert.ok(asked.some((request) => request.stepId === a.id));
    assert.ok(asked.every((request) => request.runId === runId));
    // The same step as one a paired relay runs: only that relay's name.
    logs.set(a.id, { where: 'gpu-box' });
    const there = await home.call('conv-a', 'read_run', { run: runId });
    assert.deepEqual(marked(there.body), [[a.id, undefined, 'gpu-box']]);

    // No log, or a read that fails: the step is as the engine shows it.
    logs.delete(a.id);
    assert.deepEqual((await home.call('conv-a', 'read_run', { run: runId })).body.steps, home.parts.engine().readRun(runId).steps);
    logs.set(a.id, 'broken');
    const failed = await home.call('conv-a', 'read_run', { run: runId });
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.body.steps, home.parts.engine().readRun(runId).steps);

    // The compact view asks nothing and carries neither.
    logs.set(a.id, { tail });
    asked.length = 0;
    const compact = await home.call('conv-a', 'read_run', { run: runId, view: 'compact' });
    assert.equal(compact.status, 200);
    assert.ok(compact.body.steps.every((step) => !('logTail' in step) && !('logWhere' in step)));
    assert.deepEqual(asked, []);

    // A paired relay reads the run there: the home adds the tails it has.
    pair(caller, home);
    const remote = await caller.call('conv-a', 'read_run', { relay: 'beta', run: runId });
    assert.equal(remote.status, 200, JSON.stringify(remote.body));
    assert.deepEqual(remote.body.steps.find((step) => step.id === a.id).logTail, tail);
  } finally {
    home.done();
    caller.done();
  }
});

test('read_run full: a provider key written in a script step\'s log comes back [redacted], here and to a paired relay', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-run-keys-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // Not token-shaped and no NAME=value: only the relay's key list catches it.
  const key = `deep${'q7'.repeat(6)}`;
  const home = makeRelay({ relayId: 'relay-b', name: 'beta', dataDir, logSecrets: () => [key] });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    assert.equal((await home.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' })).status, 200);
    const runId = (await home.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } })).body.run.id;
    const a = await stepOf(home, runId, 'a');
    // The relay's own script part, as for a step that ran here.
    home.db.prepare('UPDATE pipeline_steps SET handler_json = ? WHERE id = ?').run(JSON.stringify({ where: 'here' }), a.id);
    const file = scriptPaths(dataDir, runId, a.id).log;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `connecting with ${key}\ndone\n`);
    const expected = { text: 'connecting with [redacted]\ndone', size: fs.statSync(file).size, truncated: false };
    const tailOf = (body) => {
      const tail = body.steps.find((step) => step.id === a.id).logTail;
      return { ...tail, text: tail.text.replace(/\n$/, '') };
    };

    const local = await home.call('conv-a', 'read_run', { run: runId });
    assert.equal(local.status, 200, JSON.stringify(local.body));
    assert.deepEqual(tailOf(local.body), expected);
    assert.ok(!JSON.stringify(local.body).includes(key));

    const { posts } = pair(caller, home);
    const remote = await caller.call('conv-a', 'read_run', { relay: 'beta', run: runId });
    assert.equal(remote.status, 200, JSON.stringify(remote.body));
    assert.ok(posts.length > 0, 'read at the home through its peer route');
    assert.deepEqual(tailOf(remote.body), expected);
    assert.ok(!JSON.stringify(remote.body).includes(key));
  } finally {
    home.done();
    caller.done();
  }
});

test('creating asks the relay-wide right; the creator holds an edit grant, other sessions none', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    relay.state.right = false;
    const refused = await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, CODES.agentRightRequired);
    assert.match(refused.body.error, /Nothing was changed/);
    assert.equal(relay.parts.service().list().length, 0);

    relay.state.right = true;
    const made = await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.created, true);
    assert.deepEqual(made.body.grant, ['edit']);
    assert.deepEqual(relay.rights.map((request) => [request.right, request.conversationId, request.relay]), [
      ['pipelines', 'conv-a', { name: 'alpha', local: true }],
      ['pipelines', 'conv-a', { name: 'alpha', local: true }],
    ]);
    assert.match(relay.rights[0].detail, /chain/);

    const mine = await relay.call('conv-a', 'read_pipeline', { pipeline: 'chain', view: 'compact' });
    assert.deepEqual(mine.body.grant, ['edit']);
    assert.equal(mine.body.text, undefined);
    const theirs = await relay.call('conv-b', 'read_pipeline', { pipeline: 'chain' });
    assert.deepEqual(theirs.body.grant, []);
    assert.match(theirs.body.text, /pipeline: chain/);
    assert.ok(theirs.body.properties?.segmentTypes);

    // The creator changes it without a card.
    const changed = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 1, text: TITLED });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.pipeline.version, 2);
    assert.equal(relay.cards.length, 0);
  } finally {
    relay.done();
  }
});

test('another session needs its own grant: once asks each time, for this session stores it, no refuses', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' });

    relay.state.answer = { approved: false };
    const no = await relay.call('conv-b', 'update_pipeline', { pipeline: 'chain', version: 1, text: TITLED });
    assert.equal(no.status, 403);
    assert.equal(no.body.code, CODES.pipelineGrantRequired);
    assert.equal(relay.parts.service().read('chain').version, 1);
    assert.equal(relay.cards.length, 1);
    assert.deepEqual(relay.cards[0].pipelineGrant, { key: 'chain', level: 'edit', scripts: [] });
    assert.equal(relay.cards[0].conversationId, 'conv-b');
    assert.deepEqual(relay.cards[0].relay, { name: 'alpha', local: true });

    relay.state.answer = { approved: true, scope: 'once' };
    const once = await relay.call('conv-b', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } });
    assert.equal(once.status, 200, JSON.stringify(once.body));
    assert.ok(once.body.run.id);
    assert.equal(relay.cards.length, 2);
    const again = await relay.call('conv-b', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'two' } });
    assert.equal(again.status, 200);
    assert.equal(relay.cards.length, 3);
    // A run asks for the narrowest level that covers it.
    assert.deepEqual(relay.cards.slice(1).map((card) => card.pipelineGrant.level), ['run', 'run']);

    relay.state.answer = { approved: true, scope: 'session' };
    const kept = await relay.call('conv-b', 'control_run', { run: once.body.run.id, control: 'cancel' });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(relay.cards.length, 4);
    const held = await relay.call('conv-b', 'control_run', { run: again.body.run.id, control: 'cancel' });
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.equal(relay.cards.length, 4);
    assert.deepEqual((await relay.call('conv-b', 'read_pipeline', { pipeline: 'chain', view: 'compact' })).body.grant, ['run']);
  } finally {
    relay.done();
  }
});

test('a run grant runs and controls the pipeline, never changes it: a change asks again for edit; the levels read broadest first', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' });
    const pipelineId = relay.parts.service().read('chain').id;

    relay.state.answer = { approved: true, scope: 'session' };
    const ran = await relay.call('conv-b', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.deepEqual(relay.cards.map((card) => card.pipelineGrant), [{ key: 'chain', level: 'run', scripts: [] }]);
    assert.deepEqual(relay.parts.grants().levels(pipelineId, 'conv-b'), ['run']);
    const again = await relay.call('conv-b', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'two' } });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    const cancelled = await relay.call('conv-b', 'control_run', { run: ran.body.run.id, control: 'cancel' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(relay.cards.length, 1, 'the run grant covers later runs and controls');

    relay.state.answer = { approved: false };
    const refused = await relay.call('conv-b', 'update_pipeline', { pipeline: 'chain', version: 1, text: TITLED });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, CODES.pipelineGrantRequired);
    assert.match(refused.body.error, /did not allow this session to edit, run and control the pipeline "chain"/);
    assert.equal(relay.cards.length, 2);
    assert.equal(relay.cards[1].pipelineGrant.level, 'edit');
    assert.equal(relay.parts.service().read('chain').version, 1);

    relay.state.answer = { approved: true, scope: 'session' };
    const changed = await relay.call('conv-b', 'update_pipeline', { pipeline: 'chain', version: 1, text: TITLED });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(relay.cards.length, 3);
    // Granted run first, edit later: read broadest first all the same.
    assert.deepEqual(relay.parts.grants().levels(pipelineId, 'conv-b'), ['edit', 'run']);
    assert.deepEqual((await relay.call('conv-b', 'read_pipeline', { pipeline: 'chain', view: 'compact' })).body.grant, ['edit', 'run']);

    // The creator's edit grant runs and controls with no card.
    const own = await relay.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'three' } });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal((await relay.call('conv-a', 'control_run', { run: own.body.run.id, control: 'cancel' })).status, 200);
    assert.equal(relay.cards.length, 3);
  } finally {
    relay.done();
  }
});

test('control_run drop_item reaches the engine with its item: the item\'s running step is cancelled, the other item runs on', async () => {
  const FAN = [
    '---', 'pipeline: fan', 'version: 1', 'run: { max_steps: 8 }',
    'inputs:', '  - { name: refs, type: list, items: { type: text } }',
    'segments:',
    '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2 }',
    '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
    '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
    '---', '',
  ].join('\n');
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const made = await relay.call('conv-a', 'update_pipeline', { create: true, text: FAN, state: 'active' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const ran = await relay.call('conv-a', 'run_pipeline', { pipeline: 'fan', inputs: { refs: ['a', 'b'] } });
    const runId = ran.body.run.id;
    await relay.parts.engine().idle();
    const sheet = (item) => relay.db.prepare('SELECT state FROM pipeline_steps WHERE run_id = ? AND segment = ? AND item_key = ? AND superseded_at IS NULL')
      .get(runId, 'sheet', item)?.state;
    assert.deepEqual([sheet('split#0'), sheet('split#1')], ['running', 'running']);

    const dropped = await relay.call('conv-a', 'control_run', { run: runId, control: 'drop_item', item: 'split#0' });
    assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
    assert.deepEqual(dropped.body, { ok: true, relay: 'alpha', pipeline: { id: made.body.pipeline.id, key: 'fan' }, run: { id: runId, state: 'running' }, control: 'drop_item' });
    await relay.parts.engine().idle();
    assert.deepEqual([sheet('split#0'), sheet('split#1')], ['cancelled', 'running']);

    // The engine read the item: the same one again, or one no running fanout has, is refused.
    const again = await relay.call('conv-a', 'control_run', { run: runId, control: 'drop_item', item: 'split#0' });
    assert.equal(again.body.code, PIPELINE_RUN_ERRORS.runState, JSON.stringify(again.body));
    assert.match(again.body.error, /dropped already/);
    const none = await relay.call('conv-a', 'control_run', { run: runId, control: 'retry_item', item: 'split#1' });
    assert.equal(none.body.code, PIPELINE_RUN_ERRORS.runState, JSON.stringify(none.body));
    assert.match(none.body.error, /holds for no failed step/);
  } finally {
    relay.done();
  }
});

test('a stale version is refused before any card; a delete ends the pipeline\'s grants', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const made = await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN });
    await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 1, text: TITLED });
    const stale = await relay.call('conv-b', 'update_pipeline', { pipeline: 'chain', version: 1, text: CHAIN });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, PIPELINE_ERRORS.conflict);
    assert.equal(relay.cards.length, 0);

    const pipelineId = made.body.pipeline.id;
    assert.equal(relay.parts.grants().list(pipelineId).length, 1);
    const removed = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 2, delete: true });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.deleted, true);
    assert.deepEqual(relay.parts.grants().list(pipelineId), []);
  } finally {
    relay.done();
  }
});

test('step_result comes from the step\'s own session only', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' });
    const started = await relay.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } });
    const runId = started.body.run.id;
    const step = await stepOf(relay, runId, 'a');
    relay.db.prepare('UPDATE pipeline_steps SET conversation_id = ? WHERE id = ?').run('conv-b', step.id);

    const wrong = await relay.call('conv-a', 'step_result', { run: runId, step: step.id, outputs: { x: 'done' } });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.code, PIPELINE_RUN_ERRORS.stepNotYours);

    // No grant is needed for the own step, and none is asked.
    const own = await relay.call('conv-b', 'step_result', { run: runId, step: step.id, outputs: { x: 'done' } });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.state, 'succeeded');
    assert.equal(own.body.ok, true);
    assert.equal(relay.cards.length, 0);
  } finally {
    relay.done();
  }
});

test('read_run names each step\'s registered files: port, relay, path, bytes, hash and type', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' });
    const started = await relay.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } });
    const runId = started.body.run.id;
    const step = await stepOf(relay, runId, 'a');
    const at = '2026-12-01T10:00:00.000Z';
    const sha256 = 'a'.repeat(64);
    relay.parts.files().repo.insertFile({
      id: 'pf_t1', run_id: runId, step_id: step.id, port: 'x', idx: 0, relay: '', path: '/home/dev/work/board.png', kind: 'image',
      bytes: 1234, sha256, mime: 'image/png', width: 8, height: 8, seconds: null, files: null, mtime_ms: 1, state: 'ready', error: null, created_at: at, updated_at: at,
    });
    for (const view of ['full', 'compact']) {
      const read = await relay.call('conv-a', 'read_run', { run: runId, view });
      assert.equal(read.status, 200, JSON.stringify(read.body));
      const steps = read.body.steps;
      assert.deepEqual(steps.find((row) => row.id === step.id).files, [{ port: 'x', relay: 'this', path: '/home/dev/work/board.png', bytes: 1234, sha256, mime: 'image/png' }], view);
      assert.ok(steps.filter((row) => row.id !== step.id).every((row) => row.files === undefined), view);
    }
  } finally {
    relay.done();
  }
});

test('read_run full: one step carries both its registered files and its log tail; the compact view its files alone', async () => {
  const tail = { text: 'wrote board.png', size: 15, truncated: false };
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha', scripts: { async logTail() { return { tail }; } } });
  try {
    await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' });
    const runId = (await relay.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } })).body.run.id;
    const step = await stepOf(relay, runId, 'a');
    const at = '2026-12-01T10:00:00.000Z';
    const sha256 = 'b'.repeat(64);
    relay.parts.files().repo.insertFile({
      id: 'pf_t2', run_id: runId, step_id: step.id, port: 'x', idx: 0, relay: '', path: '/home/dev/work/board.png', kind: 'image',
      bytes: 1234, sha256, mime: 'image/png', width: 8, height: 8, seconds: null, files: null, mtime_ms: 1, state: 'ready', error: null, created_at: at, updated_at: at,
    });
    const files = [{ port: 'x', relay: 'this', path: '/home/dev/work/board.png', bytes: 1234, sha256, mime: 'image/png' }];
    const full = await relay.call('conv-a', 'read_run', { run: runId });
    assert.equal(full.status, 200, JSON.stringify(full.body));
    const read = full.body.steps.find((row) => row.id === step.id);
    assert.deepEqual([read.files, read.logTail], [files, tail]);
    const compact = (await relay.call('conv-a', 'read_run', { run: runId, view: 'compact' })).body.steps.find((row) => row.id === step.id);
    assert.deepEqual([compact.files, 'logTail' in compact], [files, false]);
  } finally {
    relay.done();
  }
});

// A pipeline named `key`, with `triggers` entries (plan S7).
const named = (key, triggers = []) => CHAIN.replace('pipeline: chain', `pipeline: ${key}`)
  .replace('inputs:\n', `${triggers.length ? `triggers:\n${triggers.map((entry) => `  - ${entry}\n`).join('')}` : ''}inputs:\n`);

test('run_pipeline from a step\'s session goes through the triggers: the new run carries the outer run\'s chain', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    await relay.call('conv-a', 'update_pipeline', { create: true, text: named('outer'), state: 'active' });
    await relay.call('conv-a', 'update_pipeline', { create: true, text: named('inner'), state: 'active' });
    const outer = await relay.call('conv-a', 'run_pipeline', { pipeline: 'outer', inputs: { id: 'o' } });
    assert.equal(outer.status, 200, JSON.stringify(outer.body));
    assert.deepEqual(relay.parts.engine().readRun(outer.body.run.id).run.trigger.chain || [], []);
    // conv-b is the session of outer's running step.
    const step = await stepOf(relay, outer.body.run.id, 'a');
    relay.db.prepare('UPDATE pipeline_steps SET conversation_id = ? WHERE id = ?').run('conv-b', step.id);

    const inner = await relay.call('conv-b', 'run_pipeline', { pipeline: 'inner', inputs: { id: 'i' } });
    assert.equal(inner.status, 200, JSON.stringify(inner.body));
    assert.equal(inner.body.run.state, 'running');
    const trigger = relay.parts.engine().readRun(inner.body.run.id).run.trigger;
    assert.equal(trigger.kind, 'agent');
    assert.deepEqual(trigger.chain, [relay.parts.service().read('outer').id]);
    assert.equal(trigger.chainRoot, outer.body.run.id);
    assert.equal(trigger.actor.conversationId, 'conv-b');
  } finally {
    relay.done();
  }
});

test('a loop through run_pipeline and an event (A runs B, B\'s end triggers A) ends in exactly one trigger_loop row', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    await relay.call('conv-a', 'update_pipeline', { create: true, text: named('pong'), state: 'active' });
    // ping starts again whenever a pong run changes.
    const ping = named('ping', ['{ event: { type: pipeline_changed, pipeline: pong, map: { id: event.detail.runId } } }']);
    await relay.call('conv-a', 'update_pipeline', { create: true, text: ping, state: 'active' });
    const ids = { ping: relay.parts.service().read('ping').id, pong: relay.parts.service().read('pong').id };
    const first = await relay.call('conv-a', 'run_pipeline', { pipeline: 'ping', inputs: { id: '1' } });
    const step = await stepOf(relay, first.body.run.id, 'a');
    relay.db.prepare('UPDATE pipeline_steps SET conversation_id = ? WHERE id = ?').run('conv-b', step.id);
    // ping's step agent runs pong.
    const pong = await relay.call('conv-b', 'run_pipeline', { pipeline: 'pong', inputs: { id: '2' } });
    assert.equal(pong.status, 200, JSON.stringify(pong.body));

    // pong's run changes (as the relay records it), twice: ping is in the chain.
    const triggers = relay.parts.triggers();
    const event = { type: 'pipeline_changed', sessionId: '', detail: { pipelineId: ids.pong, pipelineKey: 'pong', runId: pong.body.run.id, change: 'run_ended' } };
    assert.equal(triggers.observe(event), 1);
    assert.equal(triggers.observe(event), 0);
    const rows = relay.db.prepare('SELECT state, error_json FROM pipeline_runs WHERE pipeline_id = ? ORDER BY seq').all(ids.ping);
    assert.deepEqual(rows.map((row) => row.state), ['running', 'skipped']);
    assert.equal(JSON.parse(rows[1].error_json).code, 'trigger_loop');
  } finally {
    relay.done();
  }
});

test('read_pipeline names the pipelines it calls and the ones calling it, drafts too (S14.10)', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const kid = ['---', 'pipeline: kid', 'version: 1', 'inputs:', '  - { name: topic, type: text }', 'segments:',
      '  write: { type: agent, inputs: { topic: inputs.topic }, outputs: [{ name: draft, type: text }] }',
      'outputs: [{ name: draft, type: text, from: write.draft }]', '---', ''].join('\n');
    const top = ['---', 'pipeline: top', 'version: 1', 'inputs:', '  - { name: topic, type: text }', 'segments:',
      '  call: { type: pipeline, pipeline: kid, inputs: { topic: inputs.topic } }', '---', ''].join('\n');
    for (const [text, state] of [[kid, 'active'], [top, 'draft'], [CHAIN, 'active']]) {
      const made = await relay.call('conv-a', 'update_pipeline', { create: true, text, state });
      assert.equal(made.status, 200, JSON.stringify(made.body));
    }
    const fields = async (pipeline, view) => {
      const read = await relay.call('conv-a', 'read_pipeline', { pipeline, ...(view ? { view } : {}) });
      assert.equal(read.status, 200, JSON.stringify(read.body));
      return [read.body.calls, read.body.calledBy];
    };
    assert.deepEqual(await fields('top'), [['kid'], []]);
    assert.deepEqual(await fields('kid'), [[], ['top']]);
    assert.deepEqual(await fields('kid', 'compact'), [[], ['top']]);
    assert.deepEqual(await fields('chain', 'compact'), [[], []]);
  } finally {
    relay.done();
  }
});

// S14.6: a called pipeline (`key`) and a pipeline calling `child` (none: a plain one).
const CALLED = (key) => ['---', `pipeline: ${key}`, 'version: 1', 'inputs:', '  - { name: topic, type: text }', 'segments:',
  '  write: { type: agent, inputs: { topic: inputs.topic }, outputs: [{ name: draft, type: text }] }',
  'outputs: [{ name: draft, type: text, from: write.draft }]', '---', ''].join('\n');
const CALLING = (key, child, title) => ['---', `pipeline: ${key}`, 'version: 1', ...(title ? [`title: ${title}`] : []),
  'inputs:', '  - { name: topic, type: text }', 'segments:',
  child ? `  call: { type: pipeline, pipeline: ${child}, inputs: { topic: inputs.topic } }` : '  write: { type: agent, inputs: { topic: inputs.topic } }',
  '---', ''].join('\n');

test('every save of a pipeline calling another needs the saver\'s run grant on it, a kept call and a state-only save too; a call to a key not here refuses the save (S14.6)', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const level = pipelineGrantLevelsFor('run_pipeline').at(-1);
    const save = async (conv, input) => relay.call(conv, 'update_pipeline', input);
    const kid = await save('conv-a', { create: true, text: CALLED('kid'), state: 'active' });
    assert.equal(kid.status, 200, JSON.stringify(kid.body));
    // The creator holds edit on kid, which covers running it.
    const top = await save('conv-a', { create: true, text: CALLING('top', 'kid') });
    assert.equal(top.status, 200, JSON.stringify(top.body));
    assert.equal(relay.cards.length, 0);

    // Another session: a create that calls kid asks the card for kid; no saves nothing.
    relay.state.answer = { approved: false };
    const no = await save('conv-b', { create: true, text: CALLING('mid', 'kid') });
    assert.equal(no.status, 403);
    assert.equal(no.body.code, CODES.pipelineGrantRequired);
    assert.deepEqual(no.body.pipeline, { id: kid.body.pipeline.id, key: 'kid' });
    assert.equal(relay.cards.length, 1);
    assert.deepEqual(relay.cards[0].pipelineGrant, { key: 'kid', level, scripts: [] });
    assert.equal(relay.cards[0].conversationId, 'conv-b');
    assert.throws(() => relay.parts.service().read('mid'), (error) => error.code === PIPELINE_ERRORS.notFound);

    // An update that adds the call asks it; once stores nothing.
    const solo = await save('conv-b', { create: true, text: CALLING('solo', null) });
    assert.equal(solo.status, 200, JSON.stringify(solo.body));
    assert.equal(relay.cards.length, 1);
    relay.state.answer = { approved: true, scope: 'once' };
    const added = await save('conv-b', { pipeline: 'solo', version: 1, text: CALLING('solo', 'kid') });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.equal(relay.cards.length, 2);
    assert.equal(relay.cards[1].pipelineGrant.key, 'kid');
    assert.deepEqual(relay.parts.grants().levels(kid.body.pipeline.id, 'conv-b'), []);
    // A save that keeps the call asks again; No changes nothing. One that drops it asks nothing.
    relay.state.answer = { approved: false };
    const kept = await save('conv-b', { pipeline: 'solo', version: 2, text: CALLING('solo', 'kid', 'Solo') });
    assert.equal(kept.status, 403, JSON.stringify(kept.body));
    assert.equal(kept.body.code, CODES.pipelineGrantRequired);
    assert.deepEqual(kept.body.pipeline, { id: kid.body.pipeline.id, key: 'kid' });
    assert.equal(relay.cards.length, 3);
    assert.equal(relay.parts.service().read('solo').version, 2);
    const dropped = await save('conv-b', { pipeline: 'solo', version: 2, text: CALLING('solo', null) });
    assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
    assert.equal(relay.cards.length, 3);

    // A revert to a revision with the call asks it.
    const back = await save('conv-b', { pipeline: 'solo', version: 3, revert: 2 });
    assert.equal(back.status, 403);
    assert.equal(back.body.code, CODES.pipelineGrantRequired);
    assert.equal(relay.parts.service().read('solo').version, 3);
    assert.equal(relay.cards.length, 4);
    relay.state.answer = { approved: true, scope: 'session' };
    const reverted = await save('conv-b', { pipeline: 'solo', version: 3, revert: 2 });
    assert.equal(reverted.status, 200, JSON.stringify(reverted.body));
    assert.equal(relay.cards.length, 5);
    assert.deepEqual(relay.parts.grants().levels(kid.body.pipeline.id, 'conv-b'), [level]);
    // Holding the grant, a kept call asks nothing.
    relay.state.answer = { approved: false };
    const keptNow = await save('conv-b', { pipeline: 'solo', version: 4, text: CALLING('solo', 'kid', 'Solo') });
    assert.equal(keptNow.status, 200, JSON.stringify(keptNow.body));
    assert.equal(relay.cards.length, 5);

    // A state-only save (activate) asks too, for the pipeline under the key now: kid deleted
    // and made again by its creator is another pipeline, which conv-b holds no grant on.
    assert.equal((await save('conv-a', { pipeline: 'kid', version: 1, delete: true })).status, 200);
    const again = await save('conv-a', { create: true, text: CALLED('kid'), state: 'active' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.notEqual(again.body.pipeline.id, kid.body.pipeline.id);
    const activate = await save('conv-b', { pipeline: 'solo', version: 5, state: 'active' });
    assert.equal(activate.status, 403, JSON.stringify(activate.body));
    assert.equal(activate.body.code, CODES.pipelineGrantRequired);
    assert.deepEqual(activate.body.pipeline, { id: again.body.pipeline.id, key: 'kid' });
    assert.equal(relay.cards.length, 6);
    assert.deepEqual(relay.cards[5].pipelineGrant, { key: 'kid', level, scripts: [] });
    assert.deepEqual(['version', 'state'].map((field) => relay.parts.service().read('solo')[field]), [5, 'draft']);
    relay.state.answer = { approved: true, scope: 'session' };
    const active = await save('conv-b', { pipeline: 'solo', version: 5, state: 'active' });
    assert.equal(active.status, 200, JSON.stringify(active.body));
    assert.equal(active.body.pipeline.state, 'active');
    assert.equal(relay.cards.length, 7);
    assert.deepEqual(relay.parts.grants().levels(again.body.pipeline.id, 'conv-b'), [level]);

    // A call to a key that is no pipeline here (missing, deleted, or another pipeline's id)
    // refuses the save, a draft too, and asks no card: there is no grant to ask yet.
    relay.state.answer = { approved: true, scope: 'session' };
    const old = await save('conv-a', { create: true, text: CALLED('old'), state: 'active' });
    assert.equal((await save('conv-a', { pipeline: 'old', version: 1, delete: true })).status, 200);
    for (const [key, child] of [['lost', 'ghost'], ['late', 'old'], ['byid', top.body.pipeline.id]]) {
      const made = await save('conv-b', { create: true, text: CALLING(key, child) });
      assert.equal(made.status, 422, `${key}: ${JSON.stringify(made.body)}`);
      assert.equal(made.body.code, PIPELINE_ERRORS.unusable);
      assert.deepEqual(made.body.details.problems.map((problem) => [problem.code, problem.key]), [['call_missing', child]]);
      assert.throws(() => relay.parts.service().read(key), (error) => error.code === PIPELINE_ERRORS.notFound);
    }
    assert.ok(old.body.pipeline.id);
    assert.equal(relay.cards.length, 7);
  } finally {
    relay.done();
  }
});

// A call to a key that is missing or deleted refuses an agent's save, a draft too: there is no
// grant to ask yet. A draft the owner saved with such a call (the owner is not asked) asks at
// the session's activate save for the pipeline another session made under the key since.
for (const variant of ['missing', 'deleted']) {
  test(`a call to a ${variant} key refuses the save; the pipeline that takes the key later is asked at the activate save (S14.6)`, async () => {
    const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
    try {
      const save = async (conv, input) => relay.call(conv, 'update_pipeline', input);
      const level = pipelineGrantLevelsFor('run_pipeline').at(-1);
      relay.state.answer = { approved: true, scope: 'session' };
      if (variant === 'deleted') {
        assert.equal((await save('conv-a', { create: true, text: CALLED('ghost'), state: 'active' })).status, 200);
        assert.equal((await save('conv-a', { pipeline: 'ghost', version: 1, delete: true })).status, 200);
      }
      const missingCall = (reply) => {
        assert.equal(reply.status, 422, JSON.stringify(reply.body));
        assert.equal(reply.body.code, PIPELINE_ERRORS.unusable);
        assert.deepEqual(reply.body.details.problems.map((problem) => [problem.code, problem.key]), [['call_missing', 'ghost']]);
      };
      missingCall(await save('conv-b', { create: true, text: CALLING('lost', 'ghost') }));
      assert.throws(() => relay.parts.service().read('lost'), (error) => error.code === PIPELINE_ERRORS.notFound);
      assert.equal((await save('conv-b', { create: true, text: CALLING('lost', null) })).status, 200);
      missingCall(await save('conv-b', { pipeline: 'lost', version: 1, text: CALLING('lost', 'ghost') }));
      assert.equal(relay.parts.service().read('lost').version, 1);
      // The owner's draft keeps the call; the session's state-only save is refused while the key is not here.
      relay.parts.service().update({ kind: 'person' }, 'lost', { version: 1, text: CALLING('lost', 'ghost') });
      missingCall(await save('conv-b', { pipeline: 'lost', version: 2, state: 'draft' }));
      assert.equal(relay.cards.length, 0);

      relay.state.answer = { approved: false };
      const ghost = await save('conv-a', { create: true, text: CALLED('ghost'), state: 'active' });
      assert.equal(ghost.status, 200, JSON.stringify(ghost.body));
      const ghostId = ghost.body.pipeline.id;
      const refused = await save('conv-b', { pipeline: 'lost', version: 2, state: 'active' });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.code, CODES.pipelineGrantRequired);
      assert.deepEqual(refused.body.pipeline, { id: ghostId, key: 'ghost' });
      assert.equal(relay.cards.length, 1);
      assert.deepEqual(relay.cards[0].pipelineGrant, { key: 'ghost', level, scripts: [] });
      assert.deepEqual(['version', 'state'].map((field) => relay.parts.service().read('lost')[field]), [2, 'draft']);
      assert.deepEqual(relay.parts.grants().levels(ghostId, 'conv-b'), []);

      relay.state.answer = { approved: true, scope: 'session' };
      const active = await save('conv-b', { pipeline: 'lost', version: 2, state: 'active' });
      assert.equal(active.status, 200, JSON.stringify(active.body));
      assert.equal(active.body.pipeline.state, 'active');
      assert.deepEqual(relay.parts.grants().levels(ghostId, 'conv-b'), [level]);
    } finally {
      relay.done();
    }
  });
}

test('the grant levels and the script segments a card names', () => {
  assert.deepEqual(pipelineGrantLevelsFor('update_pipeline'), ['edit']);
  assert.deepEqual(pipelineGrantLevelsFor('run_pipeline'), ['edit', 'run']);
  assert.deepEqual(pipelineGrantLevelsFor('control_run'), ['edit', 'run']);
  assert.deepEqual(pipelineGrantLevelsFor('step_result'), []);
  assert.deepEqual(pipelineGrantLevelsFor('read_pipeline'), []);
  // A pipeline's card has no "Always allow": once, for this session, no.
  assert.deepEqual(PIPELINE_GRANT_CHOICES, ['Allow once', 'Allow for this session', 'No']);
  assert.deepEqual(pipelineScriptSegments({ segments: { a: { type: 'agent' }, render: { type: 'script' }, b: { type: 'script' } } }), ['render', 'b']);
  assert.deepEqual(pipelineScriptSegments(null), []);
  assert.equal(pairedPipelineGrantId(' relay-b ', 'pl_1'), 'relay-b/pl_1');
});

// ─── The home's side of the peer route ───────────────────────────────────────

test('the peer route takes a current pairing\'s key only, while inbound is on, and the S8.3 actions only', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry } = pair(caller, home);
    const body = { action: 'list_pipelines', args: {}, origin: { conversationId: 'conv-remote' } };
    const peer = (req) => home.tool.peer({ req, inbound: home.inbound });

    const none = await peer({ body, headers: {} });
    assert.equal(none.status, 403);
    assert.equal(none.body.code, CODES.peerKeyRequired);
    const agent = await peer(withPrincipal({ body, headers: {} }, agentPrincipal('conv-a')));
    assert.equal(agent.status, 403);
    assert.equal(agent.body.code, CODES.peerKeyRequired);
    const stale = await peer(asPeer({ body, headers: {} }, { ...callerEntry, epoch: 3 }));
    assert.equal(stale.status, 403);
    assert.equal(stale.body.code, CODES.peerKeyRequired);
    const unknown = await peer(asPeer({ body, headers: {} }, { ...callerEntry, id: 'entry-gone' }));
    assert.equal(unknown.status, 403);

    home.state.inbound = false;
    const off = await peer(asPeer({ body, headers: {} }, callerEntry));
    assert.equal(off.status, 403);
    assert.equal(off.body.code, CODES.inboundDisabled);
    home.state.inbound = true;

    const other = await peer(asPeer({ body: { ...body, action: 'list_sessions' }, headers: {} }, callerEntry));
    assert.equal(other.status, 400);
    assert.equal(other.body.code, CODES.invalidInput);
    const bad = await peer(asPeer({ body: { action: 'update_pipeline', args: { pipeline: 'x' }, origin: { conversationId: 'conv-remote' } }, headers: {} }, callerEntry));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, CODES.invalidInput);

    const listed = await peer(asPeer({ body, headers: {} }, callerEntry));
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body, { ok: true, relay: 'beta', pipelines: [] });
  } finally {
    home.done();
    caller.done();
  }
});

test('the peer route checks the caller\'s right and grant per action, and a write names its session', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry } = pair(caller, home);
    const peer = (body) => home.tool.peer({ req: asPeer({ body, headers: {} }, callerEntry), inbound: home.inbound });
    // As a calling relay builds it: its relay id (replaced by the pairing's) and the session.
    const origin = { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' };

    const noRight = await peer({ action: 'update_pipeline', args: { create: true, text: CHAIN, state: 'active' }, origin });
    assert.equal(noRight.status, 403);
    assert.equal(noRight.body.code, CODES.agentRightRequired);
    const noSession = await peer({ action: 'update_pipeline', args: { create: true, text: CHAIN }, origin: {}, rightsAllowed: ['pipelines'] });
    assert.equal(noSession.status, 400);
    assert.equal(noSession.body.field, 'origin');
    const made = await peer({ action: 'update_pipeline', args: { create: true, text: CHAIN, state: 'active' }, origin, rightsAllowed: ['pipelines'] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    // The grants live on the calling relay: the home stores none and asks no card.
    assert.deepEqual(made.body.grant, []);
    assert.deepEqual(home.parts.grants().list(made.body.pipeline.id), []);
    assert.equal(home.cards.length + home.rights.length, 0);

    const noGrant = await peer({ action: 'run_pipeline', args: { pipeline: 'chain', inputs: { id: 'one' } }, origin });
    assert.equal(noGrant.status, 403);
    assert.equal(noGrant.body.code, CODES.pipelineGrantRequired);
    const wrongLevel = await peer({ action: 'run_pipeline', args: { pipeline: 'chain', inputs: { id: 'one' } }, origin, grantLevels: ['view'] });
    assert.equal(wrongLevel.status, 403);
    const ran = await peer({ action: 'run_pipeline', args: { pipeline: 'chain', inputs: { id: 'one' } }, origin, grantLevels: ['edit'] });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    const runId = ran.body.run.id;
    const run = home.parts.engine().readRun(runId).run;
    assert.equal(run.pipelineId, made.body.pipeline.id);

    // step_result: the engine's step check, with the pairing's relay id and the origin's session.
    const step = await stepOf(home, runId, 'a');
    const open = step.state;
    assert.ok(!['succeeded', 'failed', 'cancelled'].includes(open), open);
    // The step is a session of the home itself (relay-b), with the caller's conversation id.
    home.db.prepare('UPDATE pipeline_steps SET conversation_id = ?, relay = ? WHERE id = ?').run('conv-remote', 'relay-b', step.id);
    const notThere = await peer({ action: 'step_result', args: { run: runId, step: step.id, outputs: { x: 'v' } }, origin });
    assert.equal(notThere.status, 403);
    assert.equal(notThere.body.code, PIPELINE_RUN_ERRORS.stepNotYours);
    // The body's claims never name the caller: an origin claiming the home's own
    // relay id is still relay-a (the pairing's), refused, and the step stays open.
    const spoofHome = await peer({ action: 'step_result', args: { run: runId, step: step.id, outputs: { x: 'v' } },
      origin: { relayId: 'relay-b', relayName: 'beta', conversationId: 'conv-remote' } });
    assert.equal(spoofHome.status, 403);
    assert.equal(spoofHome.body.code, PIPELINE_RUN_ERRORS.stepNotYours);
    assert.deepEqual(await stepOf(home, runId, 'a'), { id: step.id, state: open });
    // The step is relay-a's: an origin claiming another relay id is still relay-a,
    // and its result is taken.
    home.db.prepare('UPDATE pipeline_steps SET relay = ? WHERE id = ?').run('relay-a', step.id);
    const spoofOther = await peer({ action: 'step_result', args: { run: runId, step: step.id, outputs: { x: 'v' } },
      origin: { relayId: 'relay-z', relayName: 'zeta', conversationId: 'conv-remote' } });
    assert.equal(spoofOther.status, 200, JSON.stringify(spoofOther.body));
    assert.equal(spoofOther.body.state, 'succeeded');
    assert.deepEqual(await stepOf(home, runId, 'a'), { id: step.id, state: 'succeeded' });
  } finally {
    home.done();
    caller.done();
  }
});

test('the peer route shows no path of this relay\'s pipeline folder: a stored mirror warning and a step\'s cwd_refused name this relay; a local read keeps the path', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry } = pair(caller, home);
    const peer = (body) => home.tool.peer({ req: asPeer({ body, headers: {} }, callerEntry), inbound: home.inbound });
    const origin = { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' };
    const folder = path.resolve(path.sep, 'srv', 'pipelines');
    const made = await peer({ action: 'update_pipeline', args: { create: true, text: CHAIN, state: 'active' }, origin, rightsAllowed: ['pipelines'] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    // What is stored keeps the path (pipeline-mirror.mjs wrote it so).
    const stored = { path: 'chain.pipeline.md', sha256: null, writtenAt: null, rev: null, warning: { code: 'mirror_cwd_missing', message: `this relay's pipeline folder ${folder} does not exist or cannot be read` } };
    home.db.prepare('UPDATE pipelines SET mirror_json = ? WHERE id = ?').run(JSON.stringify(stored), made.body.pipeline.id);
    const pairedRead = await peer({ action: 'read_pipeline', args: { pipeline: 'chain' }, origin });
    assert.equal(pairedRead.status, 200, JSON.stringify(pairedRead.body));
    assert.equal(pairedRead.body.mirror.warning.message, 'the pipeline folder of relay "beta" does not exist or cannot be read');
    assert.equal(pairedRead.body.mirror.warning.code, 'mirror_cwd_missing');
    assert.ok(!JSON.stringify(pairedRead.body.mirror).includes(folder));
    const localRead = await home.call('conv-a', 'read_pipeline', { pipeline: 'chain' });
    assert.equal(localRead.body.mirror.warning.message, stored.warning.message);
    assert.equal(JSON.parse(home.db.prepare('SELECT mirror_json FROM pipelines WHERE id = ?').get(made.body.pipeline.id).mirror_json).warning.message, stored.warning.message);

    // A step of this relay refused at its cwd: its error, as read_run serves it.
    const ran = await peer({ action: 'run_pipeline', args: { pipeline: 'chain', inputs: { id: 'one' } }, origin, grantLevels: ['run'] });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    const runId = ran.body.run.id;
    const step = await stepOf(home, runId, 'a');
    const refusal = `this relay's pipeline folder ${folder} cannot be used: The pipeline folder breaks the path rules.`;
    home.db.prepare('UPDATE pipeline_steps SET error_json = ? WHERE id = ?').run(JSON.stringify({ code: 'cwd_refused', message: refusal }), step.id);
    const pairedRun = await peer({ action: 'read_run', args: { run: runId }, origin });
    assert.equal(pairedRun.status, 200, JSON.stringify(pairedRun.body));
    const pairedStep = pairedRun.body.steps.find((entry) => entry.id === step.id);
    assert.equal(pairedStep.error.message, 'the pipeline folder of relay "beta" cannot be used: The pipeline folder breaks the path rules.');
    assert.ok(!JSON.stringify(pairedRun.body).includes(folder));
    const localRun = await home.call('conv-a', 'read_run', { run: runId });
    assert.equal(localRun.body.steps.find((entry) => entry.id === step.id).error.message, refusal);
  } finally {
    home.done();
    caller.done();
  }
});

test('the peer route shows no path of this relay\'s pipeline folder in the mirror state a create and a save answer; a local save keeps it', async () => {
  const folder = path.resolve(path.sep, 'srv', 'pipelines');
  // A folder that breaks the path rules: the mirror warns at once, with no disk read.
  const home = makeRelay({ relayId: 'relay-b', name: 'beta', mirrorRoot: () => ({ root: folder, kind: 'pipeline', workspace: '', problem: 'The rule.' }) });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry } = pair(caller, home);
    const peer = (body) => home.tool.peer({ req: asPeer({ body, headers: {} }, callerEntry), inbound: home.inbound });
    const origin = { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' };
    const write = { origin, rightsAllowed: ['pipelines'], grantLevels: pipelineGrantLevelsFor('update_pipeline') };
    const mirrored = CHAIN.replace('version: 1', 'version: 1\nmirror: pipelines/chain.pipeline.md');
    const local = `this relay's pipeline folder ${folder} cannot be used: The rule.`;
    const paired = { code: 'mirror_cwd_missing', message: 'the pipeline folder of relay "beta" cannot be used: The rule.' };
    const made = await peer({ action: 'update_pipeline', args: { create: true, text: mirrored, state: 'active' }, ...write });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.deepEqual(made.body.mirror.warning, paired);
    assert.ok(!JSON.stringify(made.body).includes(folder));
    const saved = await peer({ action: 'update_pipeline', args: { pipeline: 'chain', version: made.body.pipeline.version, text: mirrored.replace('version: 1', 'version: 1\ntitle: Chain two') }, ...write });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.mirror.warning, paired);
    assert.ok(!JSON.stringify(saved.body).includes(folder));
    // The relay's own agent: the same save answers the path.
    const own = await home.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: saved.body.pipeline.version, text: mirrored });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.mirror.warning.message, local);
  } finally {
    home.done();
    caller.done();
  }
});

test('the peer route takes the levels that cover the action: run for a run or control, edit for a change; an older caller\'s edit still runs', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry } = pair(caller, home);
    const peer = (action, args, grantLevels) => home.tool.peer({
      req: asPeer({ body: { action, args, origin: { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' }, rightsAllowed: ['pipelines'], grantLevels }, headers: {} }, callerEntry),
      inbound: home.inbound,
    });
    assert.equal((await peer('update_pipeline', { create: true, text: CHAIN, state: 'active' })).status, 200);

    // A run grant never changes the pipeline.
    const change = await peer('update_pipeline', { pipeline: 'chain', version: 1, text: TITLED }, ['run']);
    assert.equal(change.status, 403);
    assert.equal(change.body.code, CODES.pipelineGrantRequired);
    assert.equal(home.parts.service().read('chain').version, 1);

    // This version's caller sends every level that covers the call; an older one sent ['edit'].
    for (const levels of [['run'], ['edit', 'run'], ['edit']]) {
      const ran = await peer('run_pipeline', { pipeline: 'chain', inputs: { id: levels.join('-') } }, levels);
      assert.equal(ran.status, 200, `${levels}: ${JSON.stringify(ran.body)}`);
      const cancelled = await peer('control_run', { run: ran.body.run.id, control: 'cancel' }, levels);
      assert.equal(cancelled.status, 200, `${levels}: ${JSON.stringify(cancelled.body)}`);
    }
    // An older home takes a run when the sent levels hold edit: this caller's run carries it.
    assert.ok(pipelineGrantLevelsFor('run_pipeline').includes('edit'));
    assert.ok(pipelineGrantLevelsFor('control_run').includes('edit'));

    const changed = await peer('update_pipeline', { pipeline: 'chain', version: 1, text: TITLED }, ['edit']);
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  } finally {
    home.done();
    caller.done();
  }
});

test('a pairing whose relay id names this relay (\'\', self, this) is no pairing: its step_result for a local step is refused', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry } = pair(caller, home);
    const peer = (body) => home.tool.peer({ req: asPeer({ body, headers: {} }, callerEntry), inbound: home.inbound });
    const origin = { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' };
    assert.equal((await peer({ action: 'update_pipeline', args: { create: true, text: CHAIN, state: 'active' }, origin, rightsAllowed: ['pipelines'] })).status, 200);
    const ran = await peer({ action: 'run_pipeline', args: { pipeline: 'chain', inputs: { id: 'one' } }, origin, grantLevels: ['edit'] });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    const runId = ran.body.run.id;
    const step = await stepOf(home, runId, 'a');
    const open = step.state;
    // A step of the home itself ('' is this relay), run by the caller's conversation id.
    home.db.prepare('UPDATE pipeline_steps SET conversation_id = ?, relay = ? WHERE id = ?').run('conv-remote', '', step.id);
    for (const reserved of ['this', 'self', 'SELF', '']) {
      callerEntry.relayId = reserved;
      const refused = await peer({ action: 'step_result', args: { run: runId, step: step.id, outputs: { x: 'v' } }, origin });
      assert.equal(refused.status, 403, `${JSON.stringify(reserved)}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.code, CODES.peerKeyRequired);
      assert.deepEqual(await stepOf(home, runId, 'a'), { id: step.id, state: open }, 'the step stays open');
    }
  } finally {
    home.done();
    caller.done();
  }
});

test('the peer route checks this relay\'s own permission for the pairing, whatever the calling relay allowed', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry } = pair(caller, home);
    // The calling relay allowed all of it: the right, the grant, its own permission.
    const peer = (action, args) => home.tool.peer({
      req: asPeer({ body: { action, args, origin: { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' }, rightsAllowed: ['pipelines'], grantLevels: ['edit'] }, headers: {} }, callerEntry),
      inbound: home.inbound,
    });
    const refused = (permission, action, needed) => ({
      status: 403,
      body: {
        ok: false,
        code: CODES.forbidden,
        error: `This relay gives yours the permission "${permission}"; ${action} needs "${needed}". Nothing was read or changed.`,
        permission,
        needed,
      },
    });
    const runs = () => home.db.prepare('SELECT COUNT(*) AS n FROM pipeline_runs').get().n;

    callerEntry.permission = 'read';
    assert.deepEqual(await peer('update_pipeline', { create: true, text: CHAIN, state: 'active' }), refused('read', 'update_pipeline', 'full'));
    assert.deepEqual(home.parts.service().list(), []);
    callerEntry.permission = 'full';
    const made = await peer('update_pipeline', { create: true, text: CHAIN, state: 'active' });
    assert.equal(made.status, 200, JSON.stringify(made.body));

    // read: reads only.
    callerEntry.permission = 'read';
    assert.equal((await peer('list_pipelines', {})).status, 200);
    assert.equal((await peer('read_pipeline', { pipeline: 'chain' })).status, 200);
    assert.equal((await peer('read_run', { pipeline: 'chain' })).status, 200);
    assert.deepEqual(await peer('update_pipeline', { pipeline: 'chain', version: 1, text: TITLED }), refused('read', 'update_pipeline', 'full'));
    assert.deepEqual(await peer('run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } }), refused('read', 'run_pipeline', 'prompt'));
    assert.deepEqual(await peer('control_run', { run: 'run_none', control: 'cancel' }), refused('read', 'control_run', 'prompt'));
    assert.equal(home.parts.service().read('chain').version, 1);
    assert.equal(runs(), 0);

    // prompt: runs and steers, never changes the pipeline.
    callerEntry.permission = 'prompt';
    assert.deepEqual(await peer('update_pipeline', { pipeline: 'chain', version: 1, text: TITLED }), refused('prompt', 'update_pipeline', 'full'));
    assert.equal(home.parts.service().read('chain').version, 1);
    const ran = await peer('run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(runs(), 1);
    const runId = ran.body.run.id;
    for (const [action, args] of [['list_pipelines', {}], ['read_pipeline', { pipeline: 'chain' }], ['read_run', { run: runId }]]) {
      const answer = await peer(action, args);
      assert.equal(answer.status, 200, `${action}: ${JSON.stringify(answer.body)}`);
    }

    // read: the step's own session hands in its result (the engine checks the step is its).
    const step = await stepOf(home, runId, 'a');
    home.db.prepare('UPDATE pipeline_steps SET conversation_id = ?, relay = ? WHERE id = ?').run('conv-remote', 'relay-a', step.id);
    callerEntry.permission = 'read';
    const result = await peer('step_result', { run: runId, step: step.id, outputs: { x: 'v' } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.state, 'succeeded');

    // prompt: steers the run.
    callerEntry.permission = 'prompt';
    const cancelled = await peer('control_run', { run: runId, control: 'cancel' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));

    // full: changes it.
    callerEntry.permission = 'full';
    const changed = await peer('update_pipeline', { pipeline: 'chain', version: 1, text: TITLED });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.pipeline.version, 2);
  } finally {
    home.done();
    caller.done();
  }
});

// ─── From relay A to its paired relay B ───────────────────────────────────────

test('a call naming a paired relay: locked, permission, then the home acts with the caller\'s card and grant', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { posts, homeEntry } = pair(caller, home);

    caller.state.access = false;
    const locked = await caller.call('conv-a', 'list_pipelines', { relay: 'beta' });
    assert.equal(locked.status, 403);
    assert.equal(locked.body.code, CODES.locked);
    caller.state.access = true;
    homeEntry.permission = 'read';
    const forbidden = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text: CHAIN });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.code, CODES.forbidden);
    assert.equal(posts.length, 0);
    homeEntry.permission = 'full';

    const unknown = await caller.call('conv-a', 'list_pipelines', { relay: 'gamma' });
    assert.equal(unknown.status, 404);

    // Creating there asks the right here, for that relay.
    const made = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text: CHAIN, state: 'active' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.relay, 'beta');
    assert.deepEqual(caller.rights.at(-1).relay, { name: 'beta', local: false });
    assert.deepEqual(posts.at(-1).body.rightsAllowed, ['pipelines']);
    assert.equal(posts.at(-1).body.origin.conversationId, 'conv-a');
    assert.equal(posts.at(-1).hops, 1);
    const pipelineId = made.body.pipeline.id;
    const grantId = pairedPipelineGrantId('relay-b', pipelineId);
    assert.deepEqual(made.body.grant, ['edit']);
    assert.deepEqual(caller.parts.grants().levels(grantId, 'conv-a'), ['edit']);
    assert.equal(home.parts.service().read('chain').id, pipelineId);

    const read = await caller.call('conv-a', 'read_pipeline', { relay: 'beta', pipeline: 'chain' });
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.grant, ['edit']);
    assert.deepEqual((await caller.call('conv-b', 'read_pipeline', { relay: 'beta', pipeline: 'chain' })).body.grant, []);

    // Another session: the card is shown here; a stale version is refused before it.
    const stale = await caller.call('conv-b', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 7, text: TITLED });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, PIPELINE_ERRORS.conflict);
    assert.equal(caller.cards.length, 0);
    caller.state.answer = { approved: false };
    const no = await caller.call('conv-b', 'run_pipeline', { relay: 'beta', pipeline: 'chain', inputs: { id: 'one' } });
    assert.equal(no.status, 403);
    assert.equal(no.body.code, CODES.pipelineGrantRequired);
    assert.deepEqual(caller.cards.at(-1).relay, { name: 'beta', local: false });
    assert.equal(caller.cards.at(-1).pipelineGrant.key, 'chain');
    caller.state.answer = { approved: true, scope: 'session' };
    const ran = await caller.call('conv-b', 'run_pipeline', { relay: 'beta', pipeline: 'chain', inputs: { id: 'one' } });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.deepEqual(posts.at(-1).body.grantLevels, ['edit', 'run']);
    assert.equal(posts.at(-1).body.args.pipeline, pipelineId);
    assert.equal(caller.cards.at(-1).pipelineGrant.level, 'run');
    assert.deepEqual(caller.parts.grants().levels(grantId, 'conv-b'), ['run']);
    // control_run finds the run's pipeline at the home first.
    const cancelled = await caller.call('conv-b', 'control_run', { relay: 'beta', run: ran.body.run.id, control: 'cancel' });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(caller.cards.length, 2);

    // The home's own refusals keep their codes; the update carries the version read before the card.
    const changed = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 1, text: TITLED });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(posts.at(-1).body.args.version, 1);
    const removed = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 2, delete: true });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.deepEqual(caller.parts.grants().levels(grantId, 'conv-a'), []);
    const gone = await caller.call('conv-a', 'read_pipeline', { relay: 'beta', pipeline: 'chain' });
    assert.equal(gone.status, 410);
    assert.equal(gone.body.code, PIPELINE_ERRORS.deleted);

    assert.ok(caller.audits.every((entry) => entry.relay.name === 'beta' || entry.relay.name === 'alpha'));
    assert.ok(caller.audits.some((entry) => entry.relay.id === 'relay-b' && entry.ok));
  } finally {
    home.done();
    caller.done();
  }
});

// Of the granted actions only update_pipeline needs more than run; each of its forms is stopped
// by the calling relay's own check, as the home takes that relay's word.
test('the granted actions that need more than run: update_pipeline only', () => {
  assert.deepEqual(['update_pipeline', 'run_pipeline', 'control_run'].filter((action) => !pipelineGrantLevelsFor(action).includes('run')), ['update_pipeline']);
});

const UPDATE_MODES = {
  text: { text: CHAIN },
  state: { state: 'draft' },
  'text+state': { text: CHAIN, state: 'draft' },
  delete: { delete: true },
  revert: { revert: 1 },
  'revert+state': { revert: 1, state: 'draft' },
};
for (const [form, change] of Object.entries(UPDATE_MODES)) {
  test(`a session holding only run on a paired relay's pipeline is asked for edit before an update (mode ${form}) is sent; No sends none`, async () => {
    const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
    const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
    try {
      const { posts } = pair(caller, home);
      const made = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text: CHAIN, state: 'active' });
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const changed = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 1, text: TITLED });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      const grantId = pairedPipelineGrantId('relay-b', made.body.pipeline.id);
      caller.state.answer = { approved: true, scope: 'session' };
      const ran = await caller.call('conv-b', 'run_pipeline', { relay: 'beta', pipeline: 'chain', inputs: { id: 'one' } });
      assert.equal(ran.status, 200, JSON.stringify(ran.body));
      assert.deepEqual(caller.parts.grants().levels(grantId, 'conv-b'), ['run']);

      caller.state.answer = { approved: false };
      const before = posts.length;
      const cards = caller.cards.length;
      const refused = await caller.call('conv-b', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 2, ...change });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.code, CODES.pipelineGrantRequired);
      assert.equal(caller.cards.length, cards + 1);
      assert.equal(caller.cards.at(-1).pipelineGrant.level, 'edit');
      assert.deepEqual(posts.slice(before).map((post) => post.body.action), ['read_pipeline']);
      const now = home.parts.service().read('chain');
      assert.deepEqual([now.version, now.state], [2, 'active']);
      assert.deepEqual(caller.parts.grants().levels(grantId, 'conv-b'), ['run']);
    } finally {
      home.done();
      caller.done();
    }
  });
}

test('a paired relay\'s save that adds a call is refused at the home, naming the child; one without is saved (S14.6)', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry, posts } = pair(caller, home);
    const kid = await home.call('conv-a', 'update_pipeline', { create: true, text: CALLED('kid'), state: 'active' });
    assert.equal(kid.status, 200, JSON.stringify(kid.body));
    const peer = (body) => home.tool.peer({ req: asPeer({ body, headers: {} }, callerEntry), inbound: home.inbound });
    const origin = { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' };
    const write = { origin, rightsAllowed: ['pipelines'], grantLevels: pipelineGrantLevelsFor('update_pipeline') };

    // Its grants are kept on the calling relay, so the home cannot check one on kid.
    const made = await peer({ action: 'update_pipeline', args: { create: true, text: CALLING('top', 'kid') }, ...write });
    assert.equal(made.status, 403);
    assert.equal(made.body.code, CODES.pipelineGrantRequired);
    assert.deepEqual(made.body.pipeline, { id: kid.body.pipeline.id, key: 'kid' });
    assert.match(made.body.error, /"kid"/);
    assert.throws(() => home.parts.service().read('top'), (error) => error.code === PIPELINE_ERRORS.notFound);
    // A call to a key not there yet is refused as at home, a draft too.
    const ghost = await peer({ action: 'update_pipeline', args: { create: true, text: CALLING('top', 'ghost') }, ...write });
    assert.equal(ghost.status, 422, JSON.stringify(ghost.body));
    assert.equal(ghost.body.code, PIPELINE_ERRORS.unusable);
    assert.deepEqual(ghost.body.details.problems.map((problem) => [problem.code, problem.key]), [['call_missing', 'ghost']]);
    assert.throws(() => home.parts.service().read('top'), (error) => error.code === PIPELINE_ERRORS.notFound);

    const plain = await peer({ action: 'update_pipeline', args: { create: true, text: CALLING('lone', null) }, ...write });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    const added = await peer({ action: 'update_pipeline', args: { pipeline: 'lone', version: 1, text: CALLING('lone', 'kid') }, ...write });
    assert.equal(added.status, 403);
    assert.equal(added.body.code, CODES.pipelineGrantRequired);
    assert.equal(added.body.pipeline.key, 'kid');
    assert.equal(home.parts.service().read('lone').version, 1);
    const retitled = await peer({ action: 'update_pipeline', args: { pipeline: 'lone', version: 1, text: CALLING('lone', null, 'Lone') }, ...write });
    assert.equal(retitled.status, 200, JSON.stringify(retitled.body));
    // A call it keeps, which a session here added, is saved as before.
    const host = await home.call('conv-a', 'update_pipeline', { create: true, text: CALLING('host', 'kid') });
    assert.equal(host.status, 200, JSON.stringify(host.body));
    const keptThere = await peer({ action: 'update_pipeline', args: { pipeline: 'host', version: 1, text: CALLING('host', 'kid', 'Host') }, ...write });
    assert.equal(keptThere.status, 200, JSON.stringify(keptThere.body));
    assert.equal(home.cards.length, 0);

    // From the calling relay's side the home's refusal passes through as it is.
    const before = posts.length;
    const there = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text: CALLING('far', 'kid') });
    assert.equal(posts.length, before + 1);
    assert.equal(there.status, 403);
    assert.equal(there.body.code, CODES.pipelineGrantRequired);
    assert.match(there.body.error, /"kid"/);
    assert.throws(() => home.parts.service().read('far'), (error) => error.code === PIPELINE_ERRORS.notFound);
  } finally {
    home.done();
    caller.done();
  }
});

test('a paired relay without the route answers unsupported; its step check passes through as it is', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    pair(caller, home);
    const made = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text: CHAIN, state: 'active' });
    const ran = await caller.call('conv-a', 'run_pipeline', { relay: 'beta', pipeline: 'chain', inputs: { id: 'one' } });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    const step = await stepOf(home, ran.body.run.id, 'a');
    const notYours = await caller.call('conv-a', 'step_result', { relay: 'beta', run: ran.body.run.id, step: step.id, outputs: { x: 'v' } });
    assert.equal(notYours.status, 403);
    assert.equal(notYours.body.code, PIPELINE_RUN_ERRORS.stepNotYours);
    assert.equal(notYours.body.relay, 'beta');
    home.db.prepare('UPDATE pipeline_steps SET conversation_id = ?, relay = ? WHERE id = ?').run('conv-a', 'relay-a', step.id);
    const own = await caller.call('conv-a', 'step_result', { relay: 'beta', run: ran.body.run.id, step: step.id, outputs: { x: 'v' } });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.state, 'succeeded');
    assert.ok(made.body.pipeline.id);

    home.state.offline = true;
    const older = await caller.call('conv-a', 'list_pipelines', { relay: 'beta' });
    assert.equal(older.status, 409);
    assert.equal(older.body.code, CODES.unsupported);
  } finally {
    home.done();
    caller.done();
  }
});

test('a call its own relay allows and the home refuses on its permission for the pairing: sent once, the refusal in the caller\'s words', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { posts, homeEntry, callerEntry } = pair(caller, home);
    callerEntry.permission = 'read';
    assert.equal(homeEntry.permission, 'full');
    const refused = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text: CHAIN });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, CODES.forbidden);
    assert.equal(refused.body.relay, 'beta');
    assert.equal(refused.body.remoteCode, CODES.forbidden);
    assert.equal(refused.body.permission, 'read');
    assert.equal(refused.body.needed, 'full');
    assert.match(refused.body.error, /^Relay "beta" gives this relay the permission "read"; update_pipeline needs "full" there\. Nothing was read or changed there\./);
    assert.equal(posts.length, 1, 'the caller allowed it and sent it');
    assert.equal(home.db.prepare('SELECT COUNT(*) AS n FROM pipelines').get().n, 0, 'nothing was made there');
    const listed = await caller.call('conv-a', 'list_pipelines', { relay: 'beta' });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
  } finally {
    home.done();
    caller.done();
  }
});

test('a session a paired relay\'s executor made: its step_result goes to that pairing whatever the agent names; another relay named is refused', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { posts, homeEntry } = pair(caller, home);
    caller.paired.set('gamma', { id: 'entry-gamma', relayId: 'relay-c', name: 'gamma', permission: 'full', epoch: 0 });
    await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text: CHAIN, state: 'active' });
    const ran = await caller.call('conv-a', 'run_pipeline', { relay: 'beta', pipeline: 'chain', inputs: { id: 'one' } });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    const runId = ran.body.run.id;
    const step = await stepOf(home, runId, 'a');
    home.db.prepare('UPDATE pipeline_steps SET conversation_id = ?, relay = ? WHERE id = ?').run('conv-a', 'relay-a', step.id);
    // What beta's executor left on alpha: the step's pipeline_ref and the verified origin of its key.
    caller.db.prepare('UPDATE conversations SET pipeline_ref_json = ?, origin_json = ? WHERE id = ?').run(
      JSON.stringify({ pipelineId: 'pl-chain', runId, seq: 1, stepId: step.id, segment: 'a' }),
      JSON.stringify({ relayId: 'relay-b', relayName: 'beta', verified: true, entryId: homeEntry.id, epoch: 0 }),
      'conv-a',
    );
    const sent = posts.length;
    for (const named of ['gamma', 'alpha']) {
      const refused = await caller.call('conv-a', 'step_result', { relay: named, run: runId, step: step.id, outputs: { x: 'v' } });
      assert.equal(refused.status, 400, `${named}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.code, CODES.invalidInput);
      assert.equal(refused.body.stepRelay, 'beta');
      assert.match(refused.body.error, /^This session works for a pipeline step of relay "beta"/);
    }
    assert.equal(posts.length, sent, 'nothing was sent for a refusal');
    assert.equal((await stepOf(home, runId, 'a')).state, 'running');

    const own = await caller.call('conv-a', 'step_result', { run: runId, step: step.id, outputs: { x: 'v' } });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.state, 'succeeded');
    assert.equal(posts.length, sent + 1);
    assert.equal(posts.at(-1).relay, 'beta', 'no relay named: it went home');

    const next = await stepOf(home, runId, 'b');
    home.db.prepare('UPDATE pipeline_steps SET conversation_id = ?, relay = ? WHERE id = ?').run('conv-a', 'relay-a', next.id);
    const named = await caller.call('conv-a', 'step_result', { relay: '@Beta', run: runId, step: next.id, status: 'failed' });
    assert.equal(named.status, 200, JSON.stringify(named.body));
    assert.equal(posts.length, sent + 2);
    assert.equal(posts.at(-1).relay, 'beta', 'the home\'s own name goes there too');

    caller.paired.delete('beta');
    const unpaired = await caller.call('conv-a', 'step_result', { run: runId, step: next.id, status: 'failed' });
    assert.equal(unpaired.status, 409, JSON.stringify(unpaired.body));
    assert.equal(unpaired.body.code, CODES.unknown);
    assert.equal(posts.length, sent + 2);
  } finally {
    home.done();
    caller.done();
  }
});

// ─── The project link right (RIGHTS-TOOLS) ────────────────────────────────────

const linkRights = (relay) => relay.rights.filter((request) => request.right === 'slices');

test('a save that links a pipeline to a project needs the slices right: refused, nothing is made or changed', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    relay.state.right = ['pipelines'];
    const created = await relay.call('conv-a', 'update_pipeline', { create: true, text: LINKED });
    assert.equal(created.status, 403, JSON.stringify(created.body));
    assert.equal(created.body.code, CODES.agentRightRequired);
    assert.equal(created.body.right, 'slices');
    assert.match(created.body.error, /Nothing was changed/);
    assert.deepEqual(relay.parts.service().list(), []);

    const made = await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(linkRights(relay).length, 1, 'a pipeline without a link asks no slices right');
    const linked = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 1, text: LINKED });
    assert.equal(linked.status, 403, JSON.stringify(linked.body));
    assert.equal(linked.body.code, CODES.agentRightRequired);
    assert.equal(relay.parts.service().read('chain').version, 1);
    assert.equal(relay.parts.service().read('chain').model.project, undefined);
  } finally {
    relay.done();
  }
});

test('with the slices right the link is saved; the owner is asked on the saver\'s turn, for that project and milestone', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const made = await relay.call('conv-a', 'update_pipeline', { create: true, text: LINKED });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.deepEqual(relay.rights.map((request) => [request.right, request.conversationId, request.relay]), [
      ['pipelines', 'conv-a', { name: 'alpha', local: true }],
      ['slices', 'conv-a', { name: 'alpha', local: true }],
    ]);
    assert.match(relay.rights[1].detail, /"alpha" \(milestone per_run\)/);
    // Another milestone is another link: asked again.
    const moved = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 1, text: LINKED_RUNS });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(linkRights(relay).length, 2);
    assert.match(linkRights(relay)[1].detail, /milestone runs/);
    assert.deepEqual(relay.parts.service().read('chain').model.project, { key: 'alpha', milestone: 'runs' });
  } finally {
    relay.done();
  }
});

test('a save that keeps the link as it is needs no slices right', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    assert.equal((await relay.call('conv-a', 'update_pipeline', { create: true, text: LINKED })).status, 200);
    relay.state.right = false;
    const asked = relay.rights.length;
    const changed = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 1, text: LINKED_TITLED });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.pipeline.version, 2);
    const stateOnly = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 2, state: 'active' });
    assert.equal(stateOnly.status, 200, JSON.stringify(stateOnly.body));
    assert.equal(relay.rights.length, asked);
  } finally {
    relay.done();
  }
});

test('a save that removes the link needs no slices right', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    assert.equal((await relay.call('conv-a', 'update_pipeline', { create: true, text: LINKED })).status, 200);
    relay.state.right = false;
    const asked = relay.rights.length;
    const unlinked = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 1, text: CHAIN });
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.body));
    assert.equal(relay.parts.service().read('chain').model.project, undefined);
    assert.equal(relay.rights.length, asked);
  } finally {
    relay.done();
  }
});

test('a revert onto a linked revision asks the slices right; refused, the pipeline stays as it is', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    assert.equal((await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN })).status, 200);
    assert.equal((await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 1, text: LINKED })).status, 200);
    assert.equal((await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 2, text: CHAIN })).status, 200);
    relay.state.right = false;
    const asked = linkRights(relay).length;
    // Back to revision 1, unlinked (the same text as now): nothing to ask, nothing new saved.
    const plain = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 3, revert: 1 });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(linkRights(relay).length, asked);
    const refused = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 3, revert: 2 });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, CODES.agentRightRequired);
    assert.equal(refused.body.right, 'slices');
    assert.equal(relay.parts.service().read('chain').version, 3);
    assert.equal(relay.parts.service().read('chain').model.project, undefined);
    relay.state.right = true;
    const reverted = await relay.call('conv-a', 'update_pipeline', { pipeline: 'chain', version: 3, revert: 2 });
    assert.equal(reverted.status, 200, JSON.stringify(reverted.body));
    assert.equal(reverted.body.revertedTo, 2);
    assert.equal(linkRights(relay).length, asked + 2);
    // Revision 2's text as it was: the link without a milestone (per_run by default).
    assert.deepEqual(relay.parts.service().read('chain').model.project, { key: 'alpha' });
  } finally {
    relay.done();
  }
});

test('the peer route: a link change needs the calling relay\'s word for slices; a save that keeps the link needs none', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { callerEntry } = pair(caller, home);
    const origin = { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' };
    const peer = (args, extra = {}) => home.tool.peer({ req: asPeer({ body: { action: 'update_pipeline', args, origin, ...extra }, headers: {} }, callerEntry), inbound: home.inbound });

    const noRight = await peer({ create: true, text: LINKED }, { rightsAllowed: ['pipelines'] });
    assert.equal(noRight.status, 403, JSON.stringify(noRight.body));
    assert.equal(noRight.body.code, CODES.agentRightRequired);
    assert.equal(noRight.body.right, 'slices');
    assert.deepEqual(home.parts.service().list(), []);
    const made = await peer({ create: true, text: LINKED }, { rightsAllowed: ['pipelines', 'slices'] });
    assert.equal(made.status, 200, JSON.stringify(made.body));

    const kept = await peer({ pipeline: 'chain', version: 1, text: LINKED_TITLED }, { grantLevels: ['edit'] });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    const moved = await peer({ pipeline: 'chain', version: 2, text: LINKED_RUNS }, { grantLevels: ['edit'] });
    assert.equal(moved.status, 403, JSON.stringify(moved.body));
    assert.equal(moved.body.code, CODES.agentRightRequired);
    assert.equal(home.parts.service().read('chain').version, 2);
    const allowed = await peer({ pipeline: 'chain', version: 2, text: LINKED_RUNS }, { grantLevels: ['edit'], rightsAllowed: ['slices'] });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    // The home asks no card of its own: the calling relay asked its owner.
    assert.equal(home.rights.length + home.cards.length, 0);
    // Its word counts only with this relay's own full permission for the pairing.
    callerEntry.permission = 'prompt';
    const prompt = await peer({ pipeline: 'chain', version: 3, text: LINKED }, { grantLevels: ['edit'], rightsAllowed: ['slices'] });
    assert.equal(prompt.status, 403);
    assert.equal(prompt.body.code, CODES.forbidden);
    assert.equal(home.parts.service().read('chain').version, 3);
  } finally {
    home.done();
    caller.done();
  }
});

test('a save on a paired relay: the calling relay asks slices only for a link change there, and its reads answer as before', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { posts } = pair(caller, home);
    const sent = (from) => posts.slice(from).map((post) => [post.body.action, post.body.rightsAllowed || null]);

    const made = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text: CHAIN });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.deepEqual(posts.at(-1).body.rightsAllowed, ['pipelines']);

    // A text with no link: no extra read, no right.
    let from = posts.length;
    const titled = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 1, text: TITLED });
    assert.equal(titled.status, 200, JSON.stringify(titled.body));
    assert.deepEqual(sent(from), [['read_pipeline', null], ['update_pipeline', null]]);

    // A new link: the stored model is read, the right asked here and sent along.
    from = posts.length;
    const linked = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 2, text: LINKED });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    assert.deepEqual(sent(from), [['read_pipeline', null], ['read_pipeline', null], ['update_pipeline', ['slices']]]);
    assert.deepEqual(caller.rights.at(-1).relay, { name: 'beta', local: false });
    assert.equal(caller.rights.at(-1).right, 'slices');

    // The same link again: read, not asked.
    caller.state.right = false;
    const asked = caller.rights.length;
    const kept = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 3, text: LINKED_TITLED });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(caller.rights.length, asked);

    // A revert onto the unlinked revision 2: its text is read, nothing asked.
    const plain = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 4, revert: 2 });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(caller.rights.length, asked);
    // A revert onto the linked revision 3: asked here, refused, nothing changed there.
    from = posts.length;
    const refused = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', pipeline: 'chain', version: 5, revert: 3 });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, CODES.agentRightRequired);
    assert.equal(caller.rights.at(-1).right, 'slices');
    assert.deepEqual(sent(from), [['read_pipeline', null], ['read_pipeline', null], ['read_pipeline', null]]);
    assert.equal(home.parts.service().read('chain').version, 5);

    // read_pipeline itself answers as before: the full view and one revision.
    const full = await caller.call('conv-a', 'read_pipeline', { relay: 'beta', pipeline: 'chain' });
    assert.equal(full.status, 200, JSON.stringify(full.body));
    assert.equal(full.body.text, home.parts.service().read('chain').text);
    assert.deepEqual(full.body.grant, ['edit']);
    const rev = await caller.call('conv-a', 'read_pipeline', { relay: 'beta', pipeline: 'chain', rev: 3 });
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    assert.equal(rev.body.revision.text, LINKED);
    assert.equal(rev.body.revision.rev, 3);
  } finally {
    home.done();
    caller.done();
  }
});

// ─── Step tokens (S3.7) ───────────────────────────────────────────────────────

const stepPrincipal = (conversationId) => ({ kind: 'step', conversationId, via: 'bearer' });

test('a step token hands in step_result for its own conversation, and writes nothing else (S3.7)', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    await relay.call('conv-a', 'update_pipeline', { create: true, text: CHAIN, state: 'active' });
    const started = await relay.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: { id: 'one' } });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.run.id;
    const step = await stepOf(relay, runId, 'a');
    relay.db.prepare('UPDATE pipeline_steps SET conversation_id = ? WHERE id = ?').run('conv-b', step.id);
    const auditsBefore = relay.audits.length;

    // Every other write action: the read-only refusal, whatever conversation it names.
    const writes = [
      ['update_pipeline', { pipeline: 'chain', version: 1, text: TITLED }],
      ['run_pipeline', { pipeline: 'chain', inputs: { id: 'two' } }],
    ];
    for (const [action, input] of writes) {
      const refused = await relay.call('conv-b', action, input, stepPrincipal('conv-b'));
      assert.equal(refused.status, 403, action);
      assert.equal(refused.body.code, PIPELINE_ERRORS.readOnlyCaller, action);
    }
    // step_result for another conversation: refused before the engine's step check.
    const other = await relay.call('conv-a', 'step_result', { run: runId, step: step.id, outputs: { x: 'done' } }, stepPrincipal('conv-b'));
    assert.equal(other.status, 403);
    assert.equal(other.body.code, PIPELINE_ERRORS.readOnlyCaller);
    const unbound = await relay.call('conv-b', 'step_result', { run: runId, step: step.id, outputs: { x: 'done' } }, stepPrincipal(''));
    assert.equal(unbound.status, 403);
    assert.equal(unbound.body.code, PIPELINE_ERRORS.readOnlyCaller);
    assert.equal((await stepOf(relay, runId, 'a')).state === 'succeeded', false, 'nothing was handed in');
    assert.equal(relay.cards.length, 0);

    // Its own conversation's step_result: handed in, no card, no grant.
    const own = await relay.call('conv-b', 'step_result', { run: runId, step: step.id, outputs: { x: 'done' } }, stepPrincipal('conv-b'));
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.ok, true);
    assert.equal(own.body.state, 'succeeded');
    assert.equal(relay.cards.length, 0);
    assert.deepEqual(relay.audits.slice(auditsBefore).map((entry) => entry.outcome), [
      PIPELINE_ERRORS.readOnlyCaller, PIPELINE_ERRORS.readOnlyCaller, PIPELINE_ERRORS.readOnlyCaller, PIPELINE_ERRORS.readOnlyCaller, 'ok',
    ]);
  } finally {
    relay.done();
  }
});

test('control_run {pipeline, controls}: an agent with an edit or run grant sets the switches; one without is refused and nothing changes', async () => {
  const relay = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const text = CHAIN.replace('version: 1', 'version: 1\ncontrols:\n  window: { type: switch, title: Maintenance window }');
    await relay.call('conv-a', 'update_pipeline', { create: true, text, state: 'active' });
    const value = () => relay.parts.service().read('chain').controls[0].value;

    // The creator's edit grant: no card.
    const own = await relay.call('conv-a', 'control_run', { pipeline: 'chain', controls: { window: 'on' } });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual(own.body.changed, [{ key: 'window', title: 'Maintenance window', from: 'off', to: 'on', changed: true }]);
    assert.deepEqual(own.body.controls, [{ key: 'window', title: 'Maintenance window', value: 'on' }]);
    assert.equal(relay.cards.length, 0);

    // Another session without a grant: the owner says no.
    relay.state.answer = { approved: false };
    const refused = await relay.call('conv-b', 'control_run', { pipeline: 'chain', controls: { window: 'off' } });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, CODES.pipelineGrantRequired);
    assert.equal(relay.cards.at(-1).pipelineGrant.level, 'run');
    assert.equal(value(), 'on');

    // With a run grant it may.
    relay.state.answer = { approved: true, scope: 'session' };
    const granted = await relay.call('conv-b', 'control_run', { pipeline: 'chain', controls: { window: false } });
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.equal(value(), 'off');
    const flips = relay.parts.service().revisions('chain').flips;
    assert.deepEqual(flips.map(({ from, to, actor }) => [from, to, actor.kind, actor.conversationId]), [['on', 'off', 'agent', 'conv-b'], ['off', 'on', 'agent', 'conv-a']]);

    // read_pipeline shows them; an unknown key refuses the whole set.
    assert.deepEqual((await relay.call('conv-b', 'read_pipeline', { pipeline: 'chain', view: 'compact' })).body.controls, [{ key: 'window', type: 'switch', title: 'Maintenance window', value: 'off' }]);
    const unknown = await relay.call('conv-b', 'control_run', { pipeline: 'chain', controls: { window: 'on', nobody: 'on' } });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, PIPELINE_ERRORS.controlUnknown);
    assert.equal(value(), 'off');

    // The two forms do not mix; a value is on or off.
    assert.match(validateRemoteRelayToolInput({ action: 'control_run', pipeline: 'chain', run: 'run_1', controls: { window: 'on' } }).error, /not both/);
    assert.match(validateRemoteRelayToolInput({ action: 'control_run', pipeline: 'chain', controls: { window: 'maybe' } }).error, /controls.window must be on or off/);
    assert.match(validateRemoteRelayToolInput({ action: 'control_run', pipeline: 'chain' }).error, /needs controls/);
  } finally {
    relay.done();
  }
});

test('control_run {pipeline, controls} naming a paired relay: the switches reach the home with its pipeline id and are set there', async () => {
  const home = makeRelay({ relayId: 'relay-b', name: 'beta' });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { posts } = pair(caller, home);
    const text = CHAIN.replace('version: 1', 'version: 1\ncontrols:\n  window: { type: switch, title: Maintenance window }');
    const made = await caller.call('conv-a', 'update_pipeline', { relay: 'beta', create: true, text, state: 'active' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const set = await caller.call('conv-a', 'control_run', { relay: 'beta', pipeline: 'chain', controls: { window: 'on' } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(posts.at(-1).body.args, { pipeline: made.body.pipeline.id, controls: { window: 'on' } });
    assert.deepEqual(set.body.controls, [{ key: 'window', title: 'Maintenance window', value: 'on' }]);
    assert.equal(home.parts.service().read('chain').controls[0].value, 'on');
  } finally {
    caller.done();
    home.done();
  }
});

// beta's pipeline calling ones on gamma, a relay beta is paired with (alpha is not).
const FAN = (...more) => ['---', 'pipeline: fan', 'version: 1', 'inputs:', '  - { name: id, type: text }', 'segments:',
  '  call: { type: pipeline, pipeline: render, relay: gamma, inputs: { size: 3 } }', '  after: { type: agent, inputs: { n: call.n } }',
  ...more, '---', ''].join('\n');

test('a pipeline calling one on a relay paired with its home: read_pipeline names that relay on the call segment, the calling relay\'s card lists the calls, and a save from it cannot add one', async () => {
  const gamma = { id: 'entry-gamma', relayId: 'relay-g', name: 'gamma', permission: 'full', epoch: 0 };
  const relays = {
    selfName: () => 'beta',
    resolve: (query) => (String(query).toLowerCase() === 'gamma' ? { relay: gamma } : null),
    get: (id) => (id === gamma.id ? gamma : null),
    list: () => [gamma],
    onOnline: () => () => {},
  };
  const home = makeRelay({ relayId: 'relay-b', name: 'beta', relays });
  const caller = makeRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    const { posts, callerEntry } = pair(caller, home);
    const made = await home.call('conv-a', 'update_pipeline', { create: true, text: FAN() });
    assert.equal(made.status, 200, JSON.stringify(made.body));

    // The compact read: relay and pipeline on the remote call only.
    const read = await caller.call('conv-a', 'read_pipeline', { relay: 'beta', pipeline: 'fan' });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.pipeline.segments, [
      { key: 'call', type: 'pipeline', pipeline: 'render', relay: 'gamma' },
      { key: 'after', type: 'agent' },
    ]);

    // The home's own card and the calling relay's card list the call alike.
    home.state.answer = { approved: false };
    const own = await home.call('conv-b', 'run_pipeline', { pipeline: 'fan', inputs: { id: 'one' } });
    assert.equal(own.status, 403);
    assert.deepEqual(home.cards.at(-1).pipelineGrant, { key: 'fan', level: 'run', scripts: [], remoteCalls: ['call: render on gamma'] });
    caller.state.answer = { approved: false };
    const run = await caller.call('conv-b', 'run_pipeline', { relay: 'beta', pipeline: 'fan', inputs: { id: 'one' } });
    assert.equal(run.status, 403);
    assert.equal(run.body.code, CODES.pipelineGrantRequired);
    assert.deepEqual(caller.cards.at(-1).pipelineGrant, { key: 'fan', level: 'run', scripts: [], remoteCalls: ['call: render on gamma'] });
    assert.equal(posts.at(-1).body.action, 'read_pipeline', 'refused before the run went to the home');

    // An edit lists the calls the pipeline keeps and those the new text brings in, once each.
    const more = FAN('  again: { type: pipeline, pipeline: paint, relay: gamma }');
    const edit = await caller.call('conv-b', 'update_pipeline', { relay: 'beta', pipeline: 'fan', version: 1, text: more });
    assert.equal(edit.status, 403);
    assert.deepEqual(caller.cards.at(-1).pipelineGrant, { key: 'fan', level: 'edit', scripts: [], remoteCalls: ['call: render on gamma', 'again: paint on gamma'] });
    const titled = FAN().replace('version: 1', 'version: 1\ntitle: Fan out');
    const keep = await caller.call('conv-b', 'update_pipeline', { relay: 'beta', pipeline: 'fan', version: 1, text: titled });
    assert.equal(keep.status, 403);
    assert.deepEqual(caller.cards.at(-1).pipelineGrant.remoteCalls, ['call: render on gamma']);

    // With the owner's yes here, the home still refuses a save that adds a call there: its own owner adds those.
    caller.state.answer = { approved: true, scope: 'session' };
    const added = await caller.call('conv-b', 'update_pipeline', { relay: 'beta', pipeline: 'fan', version: 1, text: more });
    assert.equal(added.status, 403, JSON.stringify(added.body));
    assert.equal(added.body.code, CODES.pipelineGrantRequired);
    assert.equal(home.parts.service().read('fan').version, 1);
    const origin = { relayId: 'relay-a', relayName: 'alpha', conversationId: 'conv-remote' };
    const peer = (args, extra = {}) => home.tool.peer({ req: asPeer({ body: { action: 'update_pipeline', args, origin, ...extra }, headers: {} }, callerEntry), inbound: home.inbound });
    const refused = await peer({ pipeline: 'fan', version: 1, text: more }, { grantLevels: ['edit'] });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, CODES.pipelineGrantRequired);
    assert.equal(refused.body.call, 'paint on gamma');
    const created = await peer({ create: true, text: FAN().replace('pipeline: fan', 'pipeline: fan-two') }, { rightsAllowed: ['pipelines'] });
    assert.equal(created.status, 403, JSON.stringify(created.body));
    assert.equal(created.body.code, CODES.pipelineGrantRequired);
    assert.equal(created.body.call, 'render on gamma');
    // A save that keeps the calls goes through.
    const kept = await caller.call('conv-b', 'update_pipeline', { relay: 'beta', pipeline: 'fan', version: 1, text: titled });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(home.parts.service().read('fan').version, 2);
    assert.equal(home.cards.length, 1, 'the home asks no card of its own for the calling relay');
  } finally {
    caller.done();
    home.done();
  }
});
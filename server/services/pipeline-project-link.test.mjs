import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import {
  PROJECT_LINK_MODEL_CACHE,
  PROJECT_LINK_PER_RUN,
  createPipelineProjectLink,
  linkKey,
  projectLinkChanged,
  projectLinkOf,
  runActorId,
} from './pipeline-project-link.mjs';
import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { createProjectParts } from './project-tool.mjs';
import { createProjectVerifier } from './project-verifier.mjs';
import { createProjectContributors } from './project-contributors.mjs';

const SELF = 'relay-a';
const OTHER = 'relay-b';
const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');
const header = (key, ...body) => lines('---', `pipeline: ${key}`, 'version: 1', ...body, '---', '');

const CHAIN = header('chain',
  'title: The chain',
  'project: { key: alpha, milestone: per_run }',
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
  '    outputs: [{ name: y, type: text }]',
  '  check:',
  '    type: check',
  '    inputs: { y: b.y }',
  '    failure: { retries: 1, then: stop }',
);

const GATED = header('gated',
  'project: { key: alpha }',
  'segments:',
  '  design:',
  '    type: agent',
  '    outputs: [{ name: board, type: text }]',
  '  gate:',
  '    type: owner_gate',
  '    inputs: { board: design.board }',
  '    options: [approve, redo]',
  '    on: { redo: design }',
);

const BRANCHED = header('branched',
  'project: { key: alpha, milestone: runs }',
  'inputs:',
  '  - { name: n, type: number }',
  'segments:',
  '  pick:',
  '    type: branch',
  '    inputs: { n: inputs.n }',
  '    when: [{ if: "n > 1", then: big }]',
  '    else: small',
  '  big:',
  '    type: agent',
  '  small:',
  '    type: agent',
);

// A fan-out whose body has an agent, a check and a gate.
const FANNED = header('fanned',
  'project: { key: alpha }',
  'run: { max_steps: 8 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 4 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }], failure: { retries: 1, then: stop } }',
  '  check: { type: check, inputs: { s: sheet.out } }',
  '  gate: { type: owner_gate, inputs: { s: sheet.out }, options: [ok] }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
);

// a may fail and be skipped (failure.skip); b needs a.x.
const SKIPPING = header('skipping',
  'project: { key: alpha }',
  'segments:',
  '  a: { type: agent, outputs: [{ name: x, type: text }], failure: { skip: true } }',
  '  b: { type: agent, inputs: { x: a.x } }',
);

// A fan-out whose sheets may fail and be skipped.
const FAN_SKIPPING = header('fanskip',
  'project: { key: alpha }',
  'run: { max_steps: 8 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 4 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }], failure: { skip: true } }',
  '  collect: { type: join, fanout: split, inputs: { outs: { from: sheet.out, required: false } } }',
);

const UNLINKED = header('plain',
  'segments:',
  '  a:',
  '    type: agent',
);

function addConversation(db, id) {
  const at = '2026-12-18T08:00:00.000Z';
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, at, at);
}

function setup({ texts = [CHAIN], repo = null, gateAnswer = () => null, project = 'alpha', milestones = [], live = false, placement = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-18T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: SELF, now: () => clock, randomId, logger: QUIET });
  for (const text of texts) {
    const made = pipelines.create(OWNER, { text, state: 'active' });
    assert.equal(made.ok, true, JSON.stringify(made));
  }
  const projects = createProjectService({ db, selfRelayId: SELF, now: () => clock, logger: QUIET, ...(placement ? { newItemsAt: () => JSON.stringify(placement) } : {}) });
  if (project) {
    projects.createProject(OWNER, { key: project, name: 'Alpha', ...(repo ? { repo } : {}) });
    for (const key of milestones) projects.addMilestone(OWNER, project, { key, title: key });
  }
  const verifier = createProjectVerifier({ db, selfRelayId: SELF, now: () => clock });
  const parts = { service: () => projects, verifier: () => verifier, selfRelayId: () => SELF };
  for (const id of ['conv-a', 'conv-b', 'conv-check', 'conv-design']) addConversation(db, id);

  const bus = createPipelineEventBus({ now: () => clock, logger: QUIET });
  const engine = createPipelineEngine({
    db,
    pipelines,
    selfRelayId: SELF,
    bus,
    cards: { raise: () => null, withdraw: () => {}, status: () => ({ status: 'pending' }) },
    liveConversationId: (id) => id,
    now: () => clock,
    randomId,
    timers: { setTimeout: () => null, clearTimeout: () => {}, setInterval: () => null, clearInterval: () => {} },
    logger: QUIET,
  });
  const liveConversationId = live
    ? (id) => db.prepare('SELECT compacted_into FROM conversations WHERE id = ?').get(id)?.compacted_into || id
    : undefined;
  const link = createPipelineProjectLink({ engine, pipelines, projects: () => parts, db, gateAnswer, liveConversationId, now: () => clock, logger: QUIET });
  link.register();
  const started = [];
  const handler = { start(ctx) { started.push(ctx); }, onEvent() {}, cancel() {}, restore() {} };
  for (const type of ['agent', 'check', 'owner_gate', 'branch']) engine.registerHandler(type, handler);

  const h = { db, pipelines, projects, engine, link, started };
  // A second link on the same tables, as after a restart.
  h.freshLink = () => createPipelineProjectLink({ engine, pipelines, projects: () => parts, db, gateAnswer, now: () => clock, logger: QUIET });
  h.ctxOf = (segment) => [...started].reverse().find((ctx) => ctx.step.segment === segment);
  h.session = async (segment, conversationId) => {
    h.ctxOf(segment).setSession({ conversationId, relay: SELF });
    await engine.idle();
  };
  h.finish = async (segment, outputs = {}, options = {}) => {
    h.ctxOf(segment).complete(outputs, options);
    await engine.idle();
  };
  h.fail = async (segment, error = { code: 'boom', message: 'it broke' }) => {
    h.ctxOf(segment).fail(error);
    await engine.idle();
  };
  // The same edges for the step of one fan-out item.
  h.item = (itemKey) => {
    const ctx = (segment) => {
      const found = [...started].reverse().find((entry) => entry.step.segment === segment && entry.step.itemKey === itemKey);
      assert.ok(found, `no started step ${segment} ${itemKey}`);
      return found;
    };
    const settle = async (fn) => { fn(); await engine.idle(); };
    return {
      session: (segment, conversationId) => settle(() => ctx(segment).setSession({ conversationId, relay: SELF })),
      finish: (segment, outputs = {}) => settle(() => ctx(segment).complete(outputs)),
      fail: (segment, error = { code: 'boom', message: 'it broke' }) => settle(() => ctx(segment).fail(error)),
    };
  };
  h.start = async (pipeline = 'chain', inputs = { id: 'one' }) => {
    const answer = engine.trigger({ pipeline, source: { kind: 'manual', actor: { kind: 'person' } }, inputs });
    await engine.idle();
    return answer;
  };
  h.slice = (key) => {
    for (const milestone of projects.readProject('alpha', { historyLimit: 0 }).milestones) {
      const found = milestone.slices.find((slice) => slice.key === key);
      if (found) return found;
    }
    return null;
  };
  h.milestone = (key) => projects.readProject('alpha', { historyLimit: 0 }).milestones.find((entry) => entry.key === key) || null;
  h.ref = (runId) => JSON.parse(db.prepare('SELECT project_ref_json FROM pipeline_runs WHERE id = ?').get(runId).project_ref_json || 'null');
  h.history = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  return h;
}

test('projectLinkOf and projectLinkChanged read the link; the helper is pure and null when unchanged or removed', () => {
  const linked = (key, milestone) => ({ project: { key, ...(milestone ? { milestone } : {}) } });
  assert.equal(projectLinkOf({}), null);
  assert.equal(projectLinkOf({ project: { milestone: 'x' } }), null);
  assert.deepEqual(projectLinkOf(linked('alpha')), { key: 'alpha', milestone: PROJECT_LINK_PER_RUN });
  assert.equal(projectLinkChanged(linked('alpha'), linked('alpha', 'per_run')), null);
  assert.equal(projectLinkChanged(linked('alpha'), {}), null);
  assert.equal(projectLinkChanged(null, null), null);
  assert.deepEqual(projectLinkChanged(null, linked('alpha')), { key: 'alpha', milestone: 'per_run' });
  assert.deepEqual(projectLinkChanged(linked('alpha'), linked('beta')), { key: 'beta', milestone: 'per_run' });
  assert.deepEqual(projectLinkChanged(linked('alpha'), linked('alpha', 'm2')), { key: 'alpha', milestone: 'm2' });
});

test('linkKey keeps short keys and cuts long ones to 40 characters with a stable hash', () => {
  assert.equal(linkKey('chain', 3, 'a'), 'chain-3-a');
  assert.equal(linkKey('slc_thing', 1), 'p-slc_thing-1');
  const long = linkKey('a-very-long-pipeline-key-of-forty-chars', 12, 'segment-with-a-long-name');
  assert.equal(long.length, 40);
  assert.equal(long, linkKey('a-very-long-pipeline-key-of-forty-chars', 12, 'segment-with-a-long-name'));
  assert.notEqual(long, linkKey('a-very-long-pipeline-key-of-forty-chars', 12, 'segment-with-a-long-namf'));
  assert.match(long, /^[A-Za-z0-9._-]+$/);
});

test('a per_run link makes a milestone per run with one slice per segment, depends_on following the wires', async () => {
  const h = setup();
  const run = await h.start();
  const milestone = h.milestone('chain-1');
  assert.ok(milestone, 'milestone chain-1');
  assert.equal(milestone.title, 'The chain run 1');
  assert.deepEqual(milestone.slices.map((slice) => slice.key), ['chain-1-a', 'chain-1-b', 'chain-1-check']);
  const ids = new Map(milestone.slices.map((slice) => [slice.key, slice.id]));
  assert.deepEqual(h.slice('chain-1-a').dependsOn, []);
  assert.deepEqual(h.slice('chain-1-b').dependsOn, [ids.get('chain-1-a')]);
  assert.deepEqual(h.slice('chain-1-check').dependsOn, [ids.get('chain-1-b')]);
  assert.match(h.slice('chain-1-a').notes, /The run is the source: editing this slice does not steer the run\./);
  assert.deepEqual(h.ref(run.runId), { projectId: h.projects.readProject('alpha').project.id, projectKey: 'alpha', milestoneKey: 'chain-1', mode: 'per_run', stem: ['chain', 1] });
  // A second run gets its own milestone when it starts (queued behind run 1 until then).
  await h.start();
  assert.equal(h.milestone('chain-2'), null);
  h.engine.controlRun(run.runId, { action: 'cancel', actor: OWNER });
  await h.engine.idle();
  assert.ok(h.milestone('chain-2'));
});

test('the relay\'s placement setting places the run\'s milestone; its slices stand in the pipeline\'s order either way', async () => {
  for (const [placement, milestones] of [
    [{ milestones: 'bottom', slices: 'top' }, ['old', 'chain-1']],
    [{ milestones: 'top', slices: 'bottom' }, ['chain-1', 'old']],
    [{ milestones: 'top', slices: 'top' }, ['chain-1', 'old']],
  ]) {
    const h = setup({ milestones: ['old'], placement });
    await h.start();
    const read = h.projects.readProject('alpha', { historyLimit: 0 });
    assert.deepEqual(read.milestones.map((m) => m.key), milestones, JSON.stringify(placement));
    assert.deepEqual(h.milestone('chain-1').slices.map((slice) => slice.key), ['chain-1-a', 'chain-1-b', 'chain-1-check'], JSON.stringify(placement));
  }
});

test('step edges move the slices: the session claims, success implements, a passing check verifies what it reads', async () => {
  const h = setup();
  await h.start();
  // The agent step has no session yet: its slice waits for onStepSession.
  assert.equal(h.slice('chain-1-a').state, 'planned');
  await h.session('a', 'conv-a');
  assert.equal(h.slice('chain-1-a').state, 'in_progress');
  assert.equal(h.slice('chain-1-a').claimed.conversationId, 'conv-a');
  await h.finish('a', { x: 'ax' });
  assert.equal(h.slice('chain-1-a').state, 'implemented');
  assert.equal(h.slice('chain-1-a').implemented.conversationId, 'conv-a');
  await h.session('b', 'conv-b');
  await h.finish('b', { y: 'by' });
  await h.session('check', 'conv-check');
  await h.finish('check', { verdict: { ok: true } });
  const b = h.slice('chain-1-b');
  assert.equal(b.state, 'verified');
  assert.equal(b.verified.by.conversationId, 'conv-check');
  assert.match(b.verified.note, /Check check passed in run 1/);
  // A check verifies only what it reads directly.
  assert.equal(h.slice('chain-1-a').state, 'implemented');
  assert.equal(h.slice('chain-1-check').state, 'implemented');
});

test('the same-line rule holds: a check in the implementer\'s session leaves a note, never a forced verify', async () => {
  const h = setup();
  await h.start();
  await h.session('a', 'conv-a');
  await h.finish('a', { x: 'ax' });
  await h.session('b', 'conv-b');
  await h.finish('b', { y: 'by' });
  await h.session('check', 'conv-b');
  await h.finish('check', { verdict: { ok: true } });
  const b = h.slice('chain-1-b');
  assert.equal(b.state, 'implemented');
  assert.match(b.notes, /Check check passed in run 1 \(attempt 1\)\.; not verified \(PROJECT_SAME_SESSION/);
});

test('a step that still names a compacted session claims for the live one, in the same line', async () => {
  const h = setup({ live: true });
  h.db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, compacted_from) VALUES (?, ?, ?, ?, ?)')
    .run('conv-a2', 'a, compacted', '2026-12-18T08:00:00.000Z', '2026-12-18T08:00:00.000Z', 'conv-a');
  h.db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run('conv-a2', 'conv-a');
  await h.start();
  await h.session('a', 'conv-a');
  // The slice keeps the lineage root; the history names the live session the step wrote as.
  const calledAs = () => h.db.prepare(`SELECT json_extract(actor_json, '$.calledAs') AS calledAs FROM project_history
    WHERE json_extract(actor_json, '$.conversationId') = 'conv-a' ORDER BY seq`).all().map((row) => row.calledAs);
  assert.equal(h.slice('chain-1-a').claimed.conversationId, 'conv-a');
  assert.deepEqual([...new Set(calledAs())], ['conv-a2']);
  await h.finish('a', { x: 'ax' });
  assert.equal(h.slice('chain-1-a').state, 'implemented');
  assert.deepEqual([...new Set(calledAs())], ['conv-a2']);
});

test('a check whose session line cannot be read falls back to a note', async () => {
  const h = setup();
  // A session whose bound origin is not readable: its line is unknown.
  h.db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, origin_json) VALUES (?, ?, ?, ?, ?)')
    .run('conv-odd', 'odd', '2026-12-18T08:00:00.000Z', '2026-12-18T08:00:00.000Z', '{not json');
  await h.start();
  await h.session('a', 'conv-a');
  await h.finish('a', { x: 'ax' });
  await h.session('b', 'conv-b');
  await h.finish('b', { y: 'by' });
  await h.session('check', 'conv-odd');
  await h.finish('check', { verdict: { ok: true } });
  const b = h.slice('chain-1-b');
  assert.equal(b.state, 'implemented');
  assert.match(b.notes, /not verified \(PROJECT_LINEAGE_UNKNOWN/);
});

test('failed attempts append notes; a retry in another session leaves the claim and notes where the work goes on', async () => {
  const h = setup();
  await h.start();
  await h.session('a', 'conv-a');
  await h.finish('a', { x: 'ax' });
  await h.session('b', 'conv-b');
  await h.finish('b', { y: 'by' });
  await h.session('check', 'conv-check');
  await h.fail('check', { code: 'verdict', message: 'the colours are off' });
  const check = h.slice('chain-1-check');
  assert.equal(check.state, 'in_progress');
  assert.match(check.notes, /Attempt 1 of check failed in run 1: verdict: the colours are off/);
  // Attempt 2 runs in another session: the claim stays with conv-check.
  await h.session('check', 'conv-a');
  assert.equal(h.slice('chain-1-check').claimed.conversationId, 'conv-check');
  assert.match(h.slice('chain-1-check').notes, /Attempt 2 of check started \(PROJECT_CLAIMED/);
});

test('the end hooks are at least once: a replay writes nothing new', async () => {
  const h = setup();
  await h.start();
  await h.session('a', 'conv-a');
  await h.finish('a', { x: 'ax' });
  const run = h.engine.readRun(h.ctxOf('a').run.id);
  const step = run.steps.find((entry) => entry.segment === 'a');
  const before = h.history();
  const notesBefore = h.slice('chain-1-a').notes;
  h.link.onStepEnded(step, run.run);
  h.link.onStepEnded({ ...step, state: 'failed', error: { code: 'x', message: 'y' } }, run.run);
  const between = h.history();
  h.link.onStepEnded({ ...step, state: 'failed', error: { code: 'x', message: 'y' } }, run.run);
  assert.equal(h.history(), between, 'the same failure note is written once');
  assert.equal(between, before + 1);
  assert.notEqual(h.slice('chain-1-a').notes, notesBefore);
});

test('a run that fails notes it on every slice still open', async () => {
  const h = setup();
  const run = await h.start();
  await h.session('a', 'conv-a');
  await h.fail('a');
  // Out of retries the run holds; the owner stops it.
  h.engine.controlRun(run.runId, { action: 'stop', actor: OWNER });
  await h.engine.idle();
  const a = h.slice('chain-1-a');
  assert.match(a.notes, /Attempt 1 of a failed in run 1: boom: it broke/);
  assert.match(a.notes, /Run 1 ended failed/);
  assert.match(h.slice('chain-1-b').notes, /Run 1 ended failed/);
});

test('a repo project: implemented without a commit is refused, so the slice stays in_progress with a note', async () => {
  const h = setup({ repo: { url: 'https://example.com/demo.git', branch: 'main' } });
  await h.start();
  await h.session('a', 'conv-a');
  await h.finish('a', { x: 'ax' });
  const a = h.slice('chain-1-a');
  assert.equal(a.state, 'in_progress');
  assert.match(a.notes, /succeeded \(run output, no commit\); the slice stays in_progress \(PROJECT_EVIDENCE_REQUIRED/);
});

test('a gate verifies as the owner who answered its card; unknown answerer or a route back leave notes', async () => {
  let answer = null;
  const h = setup({ texts: [GATED], gateAnswer: () => answer });
  await h.start('gated', {});
  await h.session('design', 'conv-design');
  await h.finish('design', { board: 'b1' });
  // Answered on another relay's Inbox: not known as this relay's owner.
  answer = { status: 'answered', answeredVia: OTHER };
  await h.finish('gate', { choice: 'approve' });
  let design = h.slice('gated-1-design');
  assert.equal(design.state, 'implemented');
  assert.match(design.notes, /Approved at gate gate: approve \(run 1\)\.; not verified: gate has no session/);

  const g = setup({ texts: [GATED], gateAnswer: () => answer });
  await g.start('gated', {});
  await g.session('design', 'conv-design');
  await g.finish('design', { board: 'b1' });
  answer = { status: 'answered', answeredVia: null };
  await g.finish('gate', { choice: 'redo' }, { route: 'design' });
  assert.match(g.slice('gated-1-gate').notes, /Gate gate chose "redo" in run 1: sent back to design/);
  assert.equal(g.slice('gated-1-design').state, 'implemented');
  // The send-back runs design again: its slice never moves back from implemented, a note says so.
  await g.session('design', 'conv-design');
  design = g.slice('gated-1-design');
  assert.equal(design.state, 'implemented');
  assert.match(design.notes, /Attempt 2 of design started; the slice is implemented and stays so\./);
  await g.finish('design', { board: 'b2' });
  await g.finish('gate', { choice: 'approve' });
  design = g.slice('gated-1-design');
  assert.equal(design.state, 'verified');
  assert.equal(design.verified.by.kind, 'person');
  assert.match(design.verified.note, /Approved at gate gate: approve/);
  assert.equal(g.slice('gated-1-gate').state, 'verified');
});

test('a gate\'s answer read from relay_asks itself: a pipeline_gate or pipeline_hold card answered here verifies; pending, another relay or another system does not', async () => {
  const h = setup({ texts: [GATED], gateAnswer: null });
  let serial = 0;
  const ask = (stepId, { system = 'pipeline_gate', status = 'answered', via = null, at = '2026-12-18T09:00:00.000Z' } = {}) => {
    serial += 1;
    h.db.prepare(`INSERT INTO relay_asks (id, conversation_id, creator_json, question, status, answered_at, answered_via, created_at, updated_at)
      VALUES (?, 'conv-design', ?, 'Q?', ?, ?, ?, ?, ?)`).run(`ask-${serial}`, JSON.stringify({ system, stepId }), status, status === 'answered' ? at : null, via, at, at);
  };
  const gateRun = async (seq, answers) => {
    await h.start('gated', {});
    await h.session('design', 'conv-design');
    await h.finish('design', { board: `b${seq}` });
    for (const entry of answers) ask(h.ctxOf('gate').step.id, entry);
    await h.finish('gate', { choice: 'approve' });
    return h.slice(`gated-${seq}-design`).state;
  };
  assert.equal(await gateRun(1, [{}]), 'verified');
  assert.equal(await gateRun(2, [{ system: 'pipeline_hold', via: SELF }]), 'verified');
  // The latest answer counts: answered on another relay after an answer here.
  assert.equal(await gateRun(3, [{}, { via: OTHER, at: '2026-12-18T10:00:00.000Z' }]), 'implemented');
  assert.equal(await gateRun(4, [{ status: 'pending' }]), 'implemented');
  assert.equal(await gateRun(5, [{ system: 'relay_tool' }]), 'implemented');
});

test('a step that failed and was skipped (failure.skip) leaves a note and its slice as it is; what it fed is dropped as another route', async () => {
  const h = setup({ texts: [SKIPPING] });
  const run = await h.start('skipping', {});
  await h.session('a', 'conv-a');
  await h.fail('a');
  const a = h.slice('skipping-1-a');
  assert.equal(a.state, 'in_progress');
  assert.match(a.notes, /Attempt 1 of a failed and was skipped in run 1: boom: it broke/);
  assert.doesNotMatch(a.notes, /took another route/);
  assert.equal(h.slice('skipping-1-b').state, 'dropped');
  assert.equal(h.engine.readRun(run.runId).run.state, 'succeeded');
});

test('a fan-out whose items all failed and were skipped keeps its body slice, with a note per item and the summary', async () => {
  const h = setup({ texts: [FAN_SKIPPING] });
  const run = await h.start('fanskip', { refs: ['r1', 'r2'] });
  for (const index of [0, 1]) await h.item(`split#${index}`).fail('sheet');
  const sheet = h.slice('fanskip-1-sheet');
  assert.notEqual(sheet.state, 'dropped');
  assert.match(sheet.notes, /Item split#0: attempt 1 of sheet failed and was skipped in run 1: boom: it broke/);
  assert.match(sheet.notes, /sheet succeeded in 0 of 2 items\. 2 skipped by their own policy: the slice stays/);
  assert.equal(h.engine.readRun(run.runId).run.skippedAfterFailure, 2);
});

test('a fixed milestone takes each run\'s slices; the route not taken drops its slice', async () => {
  const h = setup({ texts: [BRANCHED], milestones: ['runs'] });
  const run = await h.start('branched', { n: 5 });
  assert.deepEqual(h.milestone('runs').slices.map((slice) => slice.key), ['branched-1-pick', 'branched-1-big', 'branched-1-small']);
  // A branch has no session: it claims as the run.
  assert.equal(h.slice('branched-1-pick').claimed.conversationId, runActorId(run.runId));
  await h.finish('pick', {}, { route: 'big' });
  assert.equal(h.slice('branched-1-pick').state, 'implemented');
  assert.equal(h.slice('branched-1-small').state, 'dropped');
  assert.equal(h.ref(run.runId).mode, 'milestone');
  await h.start('branched', { n: 0 });
  await h.session('big', 'conv-b');
  await h.finish('big');
  assert.equal(h.engine.readRun(run.runId).run.state, 'succeeded');
  assert.equal(h.milestone('runs').slices.length, 6);
});

test('a missing milestone, a missing project or no link: the run goes on, nothing is mirrored', async () => {
  const h = setup({ texts: [BRANCHED, UNLINKED] });
  const before = h.history();
  const run = await h.start('branched', { n: 5 });
  assert.equal(h.engine.readRun(run.runId).run.state, 'running');
  assert.match(h.ref(run.runId).error, /milestone runs is not in project alpha/);
  const plain = await h.start('plain', {});
  assert.equal(h.ref(plain.runId), null);
  assert.equal(h.history(), before);

  const g = setup({ project: null });
  const lost = await g.start();
  assert.match(g.ref(lost.runId).error, /project alpha is not a project of this relay/);
  assert.equal(g.engine.readRun(lost.runId).run.state, 'running');
});

test('the project link over a fan-out run: one claim per segment, a failed item is a note, implemented when the fan-out succeeds', async () => {
  const h = setup({ texts: [FANNED] });
  const run = await h.start('fanned', { refs: ['r0', 'r1'] });
  assert.deepEqual(h.milestone('fanned-1').slices.map((slice) => slice.key), ['fanned-1-split', 'fanned-1-sheet', 'fanned-1-check', 'fanned-1-gate', 'fanned-1-collect']);
  assert.equal(h.slice('fanned-1-split').state, 'in_progress');
  assert.equal(h.slice('fanned-1-sheet').state, 'planned');
  // The first item's session claims the body slice; the second item writes nothing.
  await h.item('split#0').session('sheet', 'conv-a');
  assert.equal(h.slice('fanned-1-sheet').state, 'in_progress');
  assert.equal(h.slice('fanned-1-sheet').claimed.conversationId, 'conv-a');
  const before = h.history();
  await h.item('split#1').session('sheet', 'conv-b');
  assert.equal(h.history(), before);
  assert.equal(h.slice('fanned-1-sheet').claimed.conversationId, 'conv-a');
  // A failed item attempt is a note only.
  await h.item('split#1').fail('sheet');
  assert.equal(h.slice('fanned-1-sheet').state, 'in_progress');
  assert.match(h.slice('fanned-1-sheet').notes, /Item split#1: attempt 1 of sheet failed in run 1: boom: it broke/);
  // An item that succeeds moves nothing: the slice waits for the whole fan-out.
  await h.item('split#0').finish('sheet', { out: 'o0' });
  assert.equal(h.slice('fanned-1-sheet').state, 'in_progress');
  // The gate has no session: its first item claims as the run.
  assert.equal(h.slice('fanned-1-gate').claimed.conversationId, runActorId(run.runId));
  for (const index of [0, 1]) {
    const item = h.item(`split#${index}`);
    if (index === 1) {
      await item.session('sheet', 'conv-b');
      await item.finish('sheet', { out: 'o1' });
    }
    await item.session('check', 'conv-check');
    await item.finish('check', { verdict: { ok: true } });
    await item.finish('gate', { choice: 'ok' });
  }
  assert.equal(h.engine.readRun(run.runId).run.state, 'succeeded');
  for (const segment of ['sheet', 'check', 'gate']) {
    const slice = h.slice(`fanned-1-${segment}`);
    assert.equal(slice.state, 'implemented', segment);
    assert.equal(slice.implemented.conversationId, runActorId(run.runId), segment);
    assert.match(slice.notes, new RegExp(`Fan-out split ended in run 1: ${segment} succeeded in 2 of 2 items\\.`), segment);
  }
  assert.equal(h.slice('fanned-1-split').state, 'implemented');
  assert.equal(h.slice('fanned-1-collect').state, 'implemented');
});

test('an item check or gate that passes verifies nothing; the fan-out end leaves an implemented slice so, with a note', async () => {
  const h = setup({ texts: [FANNED], gateAnswer: () => ({ status: 'answered', answeredVia: null }) });
  await h.start('fanned', { refs: ['r0'] });
  const item = h.item('split#0');
  await item.session('sheet', 'conv-a');
  await item.finish('sheet', { out: 'o0' });
  // The owner sets the body slice implemented by hand; an item's check or gate must not verify it.
  h.projects.setSliceState(OWNER, 'alpha', 'fanned-1-sheet', { state: 'implemented' });
  await item.session('check', 'conv-check');
  await item.finish('check', { verdict: { ok: true } });
  await item.finish('gate', { choice: 'ok' });
  const sheet = h.slice('fanned-1-sheet');
  assert.equal(sheet.state, 'implemented');
  assert.ok(!sheet.verified, JSON.stringify(sheet.verified));
  assert.match(sheet.notes, /Fan-out split ended in run 1: sheet succeeded in 1 of 1 items\. The slice is implemented and stays so\./);
  assert.equal(h.slice('fanned-1-gate').state, 'implemented');
});

test('a fan-out with an empty list, or whose items were all dropped, drops its body slices with the summary note', async () => {
  const h = setup({ texts: [FANNED] });
  const empty = await h.start('fanned', { refs: [] });
  assert.equal(h.engine.readRun(empty.runId).run.state, 'succeeded');
  for (const segment of ['sheet', 'check', 'gate']) {
    const slice = h.slice(`fanned-1-${segment}`);
    assert.equal(slice.state, 'dropped', segment);
    assert.match(slice.notes, new RegExp(`Fan-out split ended in run 1: ${segment} succeeded in 0 of 0 items\\. No item finished it: dropped\\.`), segment);
  }
  assert.equal(h.slice('fanned-1-split').state, 'implemented');

  const all = await h.start('fanned', { refs: ['r0'] });
  await h.item('split#0').session('sheet', 'conv-a');
  h.engine.controlRun(all.runId, { action: 'drop_item', item: 'split#0', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.engine.readRun(all.runId).run.state, 'succeeded');
  const sheet = h.slice('fanned-2-sheet');
  assert.equal(sheet.state, 'dropped');
  assert.match(sheet.notes, /Item split#0: attempt 1 of sheet was cancelled in run 2 \(item dropped\)\./);
  assert.match(sheet.notes, /Fan-out split ended in run 2: sheet succeeded in 0 of 1 items; dropped: split#0\. No item finished it: dropped\./);
  assert.equal(h.slice('fanned-2-check').state, 'dropped');
});

test('an empty fan-out with a slice already implemented: it stays implemented and gets the summary note', async () => {
  const h = setup({ texts: [FANNED] });
  const run = await h.start('fanned', { refs: ['r0'] });
  await h.item('split#0').session('sheet', 'conv-a');
  h.projects.setSliceState(OWNER, 'alpha', 'fanned-1-check', { state: 'in_progress' });
  h.projects.setSliceState(OWNER, 'alpha', 'fanned-1-check', { state: 'implemented' });
  h.engine.controlRun(run.runId, { action: 'drop_item', item: 'split#0', actor: OWNER });
  await h.engine.idle();
  const check = h.slice('fanned-1-check');
  assert.equal(check.state, 'implemented');
  assert.match(check.notes, /Fan-out split ended in run 1: check succeeded in 0 of 1 items; dropped: split#0\. The slice is implemented and stays so\./);
  assert.equal(h.slice('fanned-1-sheet').state, 'dropped');
});

test('an item\'s claim and cancel replayed write nothing new', async () => {
  const h = setup({ texts: [FANNED] });
  const run = await h.start('fanned', { refs: ['r0', 'r1'] });
  await h.item('split#0').session('sheet', 'conv-a');
  await h.item('split#1').session('sheet', 'conv-b');
  h.engine.controlRun(run.runId, { action: 'drop_item', item: 'split#1', actor: OWNER });
  await h.engine.idle();
  const view = h.engine.readRun(run.runId);
  const claimed = view.steps.find((step) => step.segment === 'sheet' && step.itemKey === 'split#0');
  const dropped = view.steps.find((step) => step.segment === 'sheet' && step.itemKey === 'split#1');
  assert.equal(dropped.state, 'cancelled');
  const before = h.history();
  const notes = h.slice('fanned-1-sheet').notes;
  for (let again = 0; again < 2; again += 1) {
    h.link.onStepStarted(claimed, view.run);
    h.link.onStepSession(claimed, view.run);
    h.link.onStepSession(dropped, view.run);
    h.link.onStepEnded(dropped, view.run);
  }
  assert.equal(h.history(), before);
  assert.equal(h.slice('fanned-1-sheet').notes, notes);
  assert.equal(notes.match(/was cancelled in run 1 \(item dropped\)/g).length, 1);
});

test('the run\'s own writer is no session: no token, route or peer can act as it', async () => {
  const h = setup({ texts: [BRANCHED], milestones: ['runs'] });
  const run = await h.start('branched', { n: 5 });
  const id = runActorId(run.runId);
  // Not a conversation id any session, token or lineage entry carries (printable, no space).
  assert.doesNotMatch(id, /^[\x21-\x7e]{1,200}$/);
  // relay_tool writes need the calling session's row here (project-tool needWriter).
  const parts = createProjectParts({ db: h.db, selfRelayId: () => SELF, logger: QUIET });
  assert.equal(parts.hasConversation(id), false);
  // A peer naming that id is another relay's session: the run's claim is not its.
  const peer = { kind: 'peer', relayId: OTHER, conversationId: id, relayName: 'relay B', rights: ['slices'], lineage: [] };
  assert.throws(() => h.projects.setSliceState(peer, 'alpha', 'branched-1-pick', { state: 'in_progress' }),
    (error) => error instanceof ProjectError && error.code === PROJECT_ERRORS.claimed);
});

test('the engine tells onStepSession when a step names its session, once per change', async () => {
  const h = setup({ texts: [UNLINKED] });
  const told = [];
  h.engine.use({ onStepSession: (step, run) => told.push([step.segment, step.conversationId, run.state]) });
  await h.start('plain', {});
  await h.session('a', 'conv-a');
  await h.session('a', 'conv-a');
  await h.session('a', 'conv-b');
  assert.deepEqual(told, [['a', 'conv-a', 'running'], ['a', 'conv-b', 'running']]);
});

test('a step on this relay is its session\'s whatever this relay is called: \'\', self or its id', async () => {
  for (const relay of ['', 'self', SELF]) {
    const h = setup();
    await h.start();
    h.ctxOf('a').setSession({ conversationId: 'conv-a', relay });
    await h.engine.idle();
    assert.equal(h.slice('chain-1-a').claimed.conversationId, 'conv-a', `relay ${JSON.stringify(relay)}`);
    assert.equal(h.slice('chain-1-a').claimed.relayId, SELF, `relay ${JSON.stringify(relay)}`);
  }
});

test('a step on a paired relay is written as its session there, with the run, step and segment as context', async () => {
  const h = setup();
  const run = await h.start();
  const step = h.ctxOf('a').step;
  h.ctxOf('a').setSession({ conversationId: 'conv-far', relay: OTHER });
  await h.engine.idle();
  const claimed = h.slice('chain-1-a').claimed;
  assert.deepEqual([claimed.relayId, claimed.conversationId, claimed.kind], [OTHER, 'conv-far', 'agent']);
  assert.notEqual(claimed.conversationId, runActorId(run.runId));
  const context = { runId: run.runId, stepId: step.id, segment: 'a' };
  assert.deepEqual(claimed.run, context);
  const written = h.db.prepare(`SELECT actor_json FROM project_history
    WHERE json_extract(actor_json, '$.conversationId') = 'conv-far' ORDER BY seq`).all().map((row) => JSON.parse(row.actor_json));
  assert.ok(written.length >= 1);
  for (const actor of written) assert.deepEqual([actor.relayId, actor.run], [OTHER, context]);

  // Its end is the same session's: implemented with it among the implementers.
  await h.finish('a', { x: 'ax' });
  const done = h.slice('chain-1-a');
  assert.equal(done.state, 'implemented');
  assert.deepEqual(done.implementers.map((who) => [who.relayId, who.conversationId]), [[OTHER, 'conv-far']]);
  // A step on this relay keeps the same context.
  await h.session('b', 'conv-b');
  assert.deepEqual(h.slice('chain-1-b').claimed.run, { runId: run.runId, stepId: h.ctxOf('b').step.id, segment: 'b' });
});

test('sessionRefOf: the link of a step\'s session is the run\'s project and its segment\'s slice, of this relay; null where the run has none', async () => {
  const h = setup({ texts: [CHAIN, UNLINKED] });
  const run = await h.start();
  const row = h.engine.readRun(run.runId).run;
  const projectId = h.projects.readProject('alpha', { historyLimit: 0 }).project.id;
  for (const segment of ['a', 'b', 'check']) {
    assert.deepEqual(h.link.sessionRefOf({ runId: run.runId, segment, itemKey: '' }, row),
      { homeRelayId: SELF, projectId, sliceId: h.slice(`chain-1-${segment}`).id }, segment);
  }
  assert.equal(h.link.sessionRefOf({ runId: run.runId, segment: 'nowhere', itemKey: '' }, row), null);
  const plain = await h.start('plain', {});
  assert.equal(h.link.sessionRefOf(h.ctxOf('a').step, h.engine.readRun(plain.runId).run), null);
  assert.equal(h.link.sessionRefOf(null, null), null);
});

test('pausedOf: a linked step\'s project pause as the bootstrap hold reads it; null when active, unlinked or not read', async () => {
  const h = setup({ texts: [CHAIN, UNLINKED] });
  const run = await h.start();
  const row = h.engine.readRun(run.runId).run;
  const step = { runId: run.runId, segment: 'a', itemKey: '' };
  assert.equal(h.link.pausedOf(step, row), null, 'active');
  h.projects.updateProject(OWNER, 'alpha', { state: 'paused', pausedUntil: '2027-02-01' });
  assert.deepEqual(h.link.pausedOf(step, row), h.projects.resolveSessionRef('alpha').paused);
  assert.equal(h.link.pausedOf(step, row).key, 'alpha');
  assert.equal(h.link.pausedOf({ ...step, segment: 'nowhere' }, row), null, 'no slice, no link');
  const plain = await h.start('plain', {});
  assert.equal(h.link.pausedOf(h.ctxOf('a').step, h.engine.readRun(plain.runId).run), null, 'a run with no project');
  h.projects.updateProject(OWNER, 'alpha', { state: 'active' });
  assert.equal(h.link.pausedOf(step, row), null, 'resumed');
  h.projects.updateProject(OWNER, 'alpha', { state: 'paused', archived: true });
  assert.equal(h.link.pausedOf(step, row), null, 'an archived project is no wait: its create reports it');
});

test('contributors of a run\'s slices: each step\'s session once, with its relay and its segment as the role; a paired relay\'s answer counts only for the session this relay\'s step names', async () => {
  const h = setup();
  const run = await h.start();
  h.ctxOf('a').setSession({ conversationId: 'conv-far', relay: OTHER });
  await h.engine.idle();
  await h.finish('a', { x: 'ax' });
  await h.session('b', 'conv-b');
  await h.finish('b', { y: 'by' });
  h.ctxOf('check').setSession({ conversationId: 'conv-far-check', relay: OTHER });
  await h.engine.idle();
  await h.finish('check', { verdict: { ok: true } });
  assert.equal(h.engine.readRun(run.runId).run.state, 'succeeded');

  const contributors = createProjectContributors({ db: h.db, selfRelayId: () => SELF, logger: QUIET });
  const view = () => h.projects.readProject('alpha', { historyLimit: 0 });
  const id = (segment) => h.slice(`chain-1-${segment}`).id;
  // What relay B answers with its usage: its step sessions, and more than this relay asked for.
  const peers = [{
    relayId: OTHER,
    sessions: [
      { sliceId: id('a'), conversationId: 'conv-far' },
      { sliceId: id('check'), conversationId: 'conv-far-check' },
      { sliceId: id('a'), conversationId: 'conv-stranger' },
      { sliceId: id('b'), conversationId: 'conv-far' },
      { sliceId: id('check'), conversationId: 'conv-far' },
    ],
  }, { relayId: 'relay-c', sessions: [{ sliceId: id('a'), conversationId: 'conv-far' }] }];
  const lists = contributors.ofView(view(), { peers });
  assert.deepEqual(lists.get(id('a')), [{ relayId: OTHER, conversationId: 'conv-far', role: 'a' }]);
  // The check verified b's slice: its session is there too, with its own segment.
  assert.deepEqual(lists.get(id('b')), [{ relayId: SELF, conversationId: 'conv-b', role: 'b' }, { relayId: OTHER, conversationId: 'conv-far-check', role: 'check' }]);
  assert.deepEqual(lists.get(id('check')), [{ relayId: OTHER, conversationId: 'conv-far-check', role: 'check' }]);
  // The same without any answer: the run's own records name them.
  assert.deepEqual(contributors.ofView(view()), lists);

  // The step row alone lets the paired relay's answer count: with the slice's history gone, the
  // session its step names is listed by its segment, the others still are not.
  h.db.prepare(`DELETE FROM project_history WHERE json_extract(actor_json, '$.conversationId') IN ('conv-far', 'conv-far-check')`).run();
  assert.equal(contributors.ofView(view()).has(id('a')), false);
  const again = contributors.ofView(view(), { peers });
  assert.deepEqual(again.get(id('a')), [{ relayId: OTHER, conversationId: 'conv-far', role: 'a' }]);
  assert.deepEqual(again.get(id('check')), [{ relayId: OTHER, conversationId: 'conv-far-check', role: 'check' }]);
  assert.deepEqual(again.get(id('b')), [{ relayId: SELF, conversationId: 'conv-b', role: 'b' }]);
});

test('every run end clears the link\'s entries for the run, linked or not; the parsed revisions stay bounded', async () => {
  const h = setup({ texts: [CHAIN, UNLINKED] });
  const plain = await h.start('plain', {});
  assert.equal(h.link.sizes().plans, 1);
  await h.finish('a');
  assert.equal(h.engine.readRun(plain.runId).run.state, 'succeeded');
  assert.deepEqual({ ...h.link.sizes(), models: 0 }, { plans: 0, models: 0, warned: 0 });

  const lost = setup({ project: null });
  const run = await lost.start();
  assert.equal(lost.link.sizes().warned, 1);
  lost.engine.controlRun(run.runId, { action: 'cancel', actor: OWNER });
  await lost.engine.idle();
  assert.equal(lost.link.sizes().plans, 0);
  assert.equal(lost.link.sizes().warned, 0);

  // More revisions than the cache holds, each read once: the oldest are let go.
  let version = h.pipelines.read('plain').version;
  for (let at = 0; at < PROJECT_LINK_MODEL_CACHE + 6; at += 1) {
    version = h.pipelines.update(OWNER, 'plain', { text: UNLINKED.replace('pipeline: plain', `pipeline: plain\ntitle: Plain ${at}`), version }).version;
    const view = h.pipelines.read('plain');
    h.link.onRunEnded({ id: `run_fake${at}`, pipelineId: view.id, pipelineKey: 'plain', rev: view.version, seq: at + 2, state: 'succeeded' });
  }
  assert.equal(h.link.sizes().models, PROJECT_LINK_MODEL_CACHE);
  assert.equal(h.link.sizes().plans, 0);
});

test('a pipeline deleted and made again under its key: its new run 1 never adopts the old run 1\'s milestone or slices', async () => {
  const h = setup();
  const first = await h.start();
  await h.session('a', 'conv-a');
  await h.finish('a', { x: 'ax' });
  await h.session('b', 'conv-b');
  await h.finish('b', { y: 'by' });
  await h.session('check', 'conv-check');
  await h.finish('check', { verdict: { ok: true } });
  assert.equal(h.engine.readRun(first.runId).run.state, 'succeeded');
  const before = Object.fromEntries(['a', 'b', 'check'].map((segment) => [segment, h.slice(`chain-1-${segment}`).state]));
  assert.deepEqual(before, { a: 'implemented', b: 'verified', check: 'implemented' });

  h.pipelines.remove(OWNER, 'chain');
  assert.equal(h.pipelines.create(OWNER, { text: CHAIN, state: 'active' }).ok, true);
  const again = await h.start();
  assert.equal(h.engine.readRun(again.runId).run.seq, 1);
  const { milestoneKey } = h.ref(again.runId);
  assert.notEqual(milestoneKey, 'chain-1');
  assert.match(milestoneKey, /^chain-[0-9a-f]{6}-1$/);
  assert.deepEqual(h.milestone(milestoneKey).slices.map((slice) => slice.key), ['a', 'b', 'check'].map((segment) => `${milestoneKey}-${segment}`));
  assert.equal(h.milestone('chain-1').slices.length, 3);

  // The new run's steps move only its own slices.
  await h.session('a', 'conv-a');
  await h.fail('a');
  await h.session('a', 'conv-b');
  assert.equal(h.slice(`${milestoneKey}-a`).state, 'in_progress');
  assert.deepEqual(Object.fromEntries(['a', 'b', 'check'].map((segment) => [segment, h.slice(`chain-1-${segment}`).state])), before);
  assert.doesNotMatch(h.slice('chain-1-a').notes, /failed in run 1/);

  // After a restart both runs find their own keys again.
  const fresh = h.freshLink();
  assert.equal(fresh.planOf(h.engine.readRun(again.runId).run).milestoneKey, milestoneKey);
  assert.equal(fresh.planOf(h.engine.readRun(first.runId).run).milestoneKey, 'chain-1');
});

test('a restart takes the keys the run stored: edited notes and goal never make a second set; the same ref is not written again', async () => {
  const h = setup();
  const run = await h.start();
  await h.session('a', 'conv-a');
  const row = () => h.db.prepare('SELECT project_ref_json AS ref, updated_at AS at FROM pipeline_runs WHERE id = ?').get(run.runId);
  const before = row();
  // The owner rewrites what marked the run's milestone and slices as its own.
  h.projects.updateMilestone(OWNER, 'alpha', 'chain-1', { goal: 'Our sprint.' });
  for (const segment of ['a', 'b', 'check']) h.projects.editSlice(OWNER, 'alpha', `chain-1-${segment}`, { notes: 'Rewritten by hand.' });
  const milestones = h.projects.readProject('alpha', { historyLimit: 0 }).milestones.map((entry) => entry.key);

  const fresh = h.freshLink();
  const plan = fresh.planOf(h.engine.readRun(run.runId).run);
  assert.equal(plan.milestoneKey, 'chain-1');
  assert.deepEqual([...plan.slices.values()], ['chain-1-a', 'chain-1-b', 'chain-1-check']);
  assert.deepEqual(h.projects.readProject('alpha', { historyLimit: 0 }).milestones.map((entry) => entry.key), milestones);
  assert.equal(h.milestone('chain-1').slices.length, 3);
  assert.deepEqual(row(), before);
});

test('new slices on top: a restart that finds only some of the run\'s slices puts the rest after them, in the pipeline\'s order', async () => {
  const h = setup({ placement: { milestones: 'bottom', slices: 'top' } });
  const run = await h.start();
  const projectId = h.projects.readProject('alpha').project.id;
  // The relay stopped after the first slice was written: the later two were never made.
  for (const segment of ['b', 'check']) {
    h.db.prepare('DELETE FROM project_slices WHERE project_id = ? AND key = ?').run(projectId, `chain-1-${segment}`);
    h.db.prepare('DELETE FROM project_write_results WHERE project_id = ? AND write_id = ?').run(projectId, `pl:${run.runId}:slice:${segment}`);
    h.db.prepare('DELETE FROM project_history WHERE project_id = ? AND write_id = ?').run(projectId, `pl:${run.runId}:slice:${segment}`);
  }
  // The owner put a slice of their own on top meanwhile.
  h.projects.addSlice(OWNER, 'alpha', { milestone: 'chain-1', key: 'glaze-jars', title: 'Glaze the clay jars' });
  assert.deepEqual(h.milestone('chain-1').slices.map((slice) => slice.key), ['glaze-jars', 'chain-1-a']);

  const plan = h.freshLink().planOf(h.engine.readRun(run.runId).run);
  assert.equal(plan.milestoneKey, 'chain-1');
  // The missing ones follow the one that is there, not above it.
  assert.deepEqual(h.milestone('chain-1').slices.map((slice) => slice.key), ['glaze-jars', 'chain-1-a', 'chain-1-b', 'chain-1-check']);
});

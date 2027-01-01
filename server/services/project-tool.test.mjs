import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_COMMIT_CHECK_LIMIT,
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_PROJECT_ERROR_CODES,
  REMOTE_RELAY_PROJECT_LIMITS,
  REMOTE_RELAY_PROJECT_LINK_KINDS,
  REMOTE_RELAY_SLICE_STATES,
  REMOTE_RELAY_TOOL_DESCRIPTION,
} from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { createAgentRightsService } from './agent-rights-service.mjs';
import { COMMIT_CHECK_LIMIT } from './project-commit-check.mjs';
import { LINK_KINDS, PROJECT_ERRORS as E, SLICE_STATES } from './project-service.mjs';
import { neededRights, planProjectWrite, stepRights } from './project-peer.mjs';
import { createProjectParts, createProjectTool } from './project-tool.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SELF = 'relay-self-id';
const NAME = 'win-test';
const COMMIT = 'c'.repeat(40);
const REPO = { url: 'https://example.com/demo.git', branch: 'main' };
const CHECKED_AT = '2026-12-01T09:00:00.000Z';
const WORKSPACE = '/home/dev/garden-checkout-q7z';
const owner = { kind: 'person' };

function fakeChecker(answer = { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: CHECKED_AT }) {
  const calls = [];
  return {
    calls,
    async checkCommit(input) {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(input) : answer;
    },
  };
}

function addConversation(db, id, { origin = null, workspace = null, provider = null } = {}) {
  const at = '2026-12-01T08:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, origin_json, runtime_workspace_root_path)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, id, at, at, origin ? JSON.stringify(origin) : null, workspace);
  if (provider) {
    db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, runtime_key, provider_type, created_at, last_used_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(`rs-${id}`, id, `key-${id}`, provider, at, at);
  }
}

/**
 * This relay with its database: a person's session c-root, and two sessions
 * it started (c-1, the caller; c-impl, another worker). Project "garden"
 * (milestone m1: s1 planned, s2 ready), a draft "sketch" and an archived
 * "shed". The dispatcher is the real one; the project parts are real.
 */
function setup({
  rightLevels = {},
  rightAnswer = { approved: true, scope: 'once' },
  caller = {},
  checker = fakeChecker(),
  repo = null,
  callerProvider = null,
  wrapParts = null,
  asks = false,
} = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const fromRoot = { local: true, relayId: SELF, conversationId: 'c-root' };
  addConversation(db, 'c-root');
  addConversation(db, 'c-1', { origin: fromRoot, workspace: WORKSPACE, provider: callerProvider });
  addConversation(db, 'c-impl', { origin: fromRoot, workspace: WORKSPACE });
  const parts = createProjectParts({ db, selfRelayId: () => SELF, checker, logger: { log() {}, warn() {} } });
  const service = parts.service();
  service.createProject(owner, { key: 'garden', name: 'Garden', goal: 'A quiet garden', ...(repo ? { repo } : {}) });
  service.addMilestone(owner, 'garden', { key: 'm1', title: 'Beds' });
  service.addSlice(owner, 'garden', { milestone: 'm1', key: 's1', title: 'Soil' });
  service.addSlice(owner, 'garden', { milestone: 'm1', key: 's2', title: 'Seeds', state: 'ready' });
  service.createProject(owner, { key: 'sketch', name: 'Sketch', state: 'draft' });
  service.createProject(owner, { key: 'shed', name: 'Shed' });
  service.updateProject(owner, 'shed', { archived: true });

  const rightCards = [];
  const approvals = [];
  const logs = [];
  const events = [];
  const grants = new Set();
  let storedLevels = { ...rightLevels };
  const agentRights = createAgentRightsService({
    readLevels: () => storedLevels,
    writeLevels: (levels) => { storedLevels = levels; },
    repository: {
      hasUnlock: (conversationId, key) => grants.has(`${conversationId}\n${key}`),
      recordUnlock: (conversationId, key) => { grants.add(`${conversationId}\n${key}`); return true; },
      deleteUnlock: (conversationId, key) => grants.delete(`${conversationId}\n${key}`),
    },
    requestApproval: async (request) => {
      rightCards.push(request.agentRight.right);
      return typeof rightAnswer === 'function' ? rightAnswer(request) : rightAnswer;
    },
  });
  let uuid = 0;
  const clock = { now: Date.parse('2026-12-01T10:00:00.000Z') };
  // The relay's asks, wired to the plan stubs as the runtime does.
  const relayAsks = asks ? createRelayAskService({
    db,
    now: () => clock.now,
    onAnswered: (ask) => service.answerStub(ask.id, { answer: ask.answer, choice: ask.choice, dismissed: ask.status === 'dismissed' }),
    checkAnswer: (ask) => service.stubAnswerBlock(ask.id),
    logger: { log() {}, warn() {} },
  }) : null;
  const dispatcher = createRemoteRelayDispatcher({
    registry: {
      list: () => [],
      resolve: () => ({ error: 'unknown', names: [] }),
      selfIdentity: () => ({ relayId: SELF, name: NAME, version: '0.9.4', remoteRelays: { protocol: 1, inbound: true } }),
      selfName: () => NAME,
      instanceId: () => SELF,
      agentRights,
    },
    client: { request: async () => { throw new Error('no paired relay in this test'); } },
    localClient: { request: async () => { throw new Error('no route of this relay in this test'); } },
    getAgentSessionsSettings: () => null,
    repository: {},
    getCallerContext: async (conversationId) => ({
      conversationId, title: 'planner', provider: 'claude', mode: 'agent', processingRowId: 'q-1', userMessageId: 'q-1', hops: 0, origins: [], ...caller,
    }),
    requestApproval: async (request) => { approvals.push(request); return true; },
    now: () => clock.now,
    logger: { log: (line) => logs.push(String(line)), warn: (line) => logs.push(String(line)) },
    emitStatusEvent: (event) => events.push(event),
    randomUUID: () => `uuid-${++uuid}`,
    projects: wrapParts ? wrapParts(parts) : parts,
    relayAsks,
  });
  // A call carries the calling session's own agent token unless `req` is given.
  const run = (action, args = {}, { conversationId = 'c-1', ...opts } = {}) => dispatcher.dispatch({
    conversationId, action, args, req: 'req' in opts ? opts.req : sessionToken(conversationId),
  });
  const history = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  const writeIds = () => db.prepare('SELECT write_id FROM project_write_results ORDER BY rowid').all().map((row) => row.write_id);
  const slice = (key) => db.prepare('SELECT * FROM project_slices WHERE key = ?').get(key);
  const project = (key) => db.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  const audits = () => events.filter((event) => event.type === 'remote_relay');
  return {
    db, parts, service, dispatcher, run, rightCards, approvals, logs, events, audits, history, writeIds, slice, project, clock,
    levels: () => storedLevels, grants, relayAsks,
  };
}

// An implementer's own `implemented` of s2 in a project with a repo.
function implementedByWorker(ctx) {
  const actor = { kind: 'agent', relayId: SELF, relayName: NAME, rights: [], ...ctx.parts.verifier().verifierContext('c-impl') };
  ctx.service.setSliceState(actor, 'garden', 's2', { state: 'in_progress' });
  ctx.service.setSliceState(actor, 'garden', 's2', { state: 'implemented', commit: COMMIT, branch: 'feat/seeds' });
}

const ownerToken = () => tagPrincipal({}, { kind: 'owner' });
const cliToken = () => tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.cli });
function sessionToken(conversationId) {
  return tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId });
}

// ─── The contract mirrors the service ────────────────────────────────────────

test('the contract names the service\'s states, link kinds, codes and commit check limit', () => {
  assert.deepEqual([...REMOTE_RELAY_SLICE_STATES], [...SLICE_STATES]);
  assert.deepEqual([...REMOTE_RELAY_PROJECT_LINK_KINDS], [...LINK_KINDS]);
  assert.deepEqual([...REMOTE_RELAY_PROJECT_ERROR_CODES].sort(), [...new Set(Object.values(E))].sort());
  assert.equal(REMOTE_RELAY_COMMIT_CHECK_LIMIT, COMMIT_CHECK_LIMIT);
  assert.ok(REMOTE_RELAY_TOOL_DESCRIPTION.includes(COMMIT_CHECK_LIMIT));
});

// ─── Reads ───────────────────────────────────────────────────────────────────

test('list_projects leaves out drafts and archived projects; read_project and next_slice refuse a draft', async () => {
  const ctx = setup();
  const listed = await ctx.run('list_projects');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.relay, NAME);
  assert.deepEqual(listed.body.projects.map((row) => row.key), ['garden']);
  assert.equal('archived' in listed.body.projects[0], false);
  const read = await ctx.run('read_project', { project: 'garden' });
  assert.equal(read.status, 200);
  assert.equal(read.body.project.key, 'garden');
  assert.deepEqual(read.body.milestones[0].slices.map((row) => row.key), ['s1', 's2']);
  assert.deepEqual(read.body.pendingVerifications, []);
  const next = await ctx.run('next_slice', { project: 'garden', relay: NAME });
  assert.equal(next.status, 200);
  assert.equal(next.body.slice.key, 's2');
  for (const action of ['read_project', 'next_slice']) {
    const draft = await ctx.run(action, { project: 'sketch' });
    assert.equal(draft.status, 409, action);
    assert.equal(draft.body.code, E.draft);
  }
  const missing = await ctx.run('read_project', { project: 'nowhere' });
  assert.equal(missing.body.code, E.notFound);
  assert.equal(ctx.audits().length, 0, 'reads get no audit line');
  assert.equal(ctx.rightCards.length, 0);
});

test('read_project carries the usage of the project\'s turns: no week from before counting began, the paired relays as a count; a milestone asked for narrows the lines', async () => {
  const ctx = setup();
  const garden = ctx.service.readProject('garden', { historyLimit: 0 });
  const s1 = garden.milestones[0].slices[0].id;
  ctx.db.prepare('UPDATE conversations SET project_ref_json = ? WHERE id = ?').run(JSON.stringify({ homeRelayId: SELF, projectId: garden.project.id, sliceId: s1, setAt: '2026-12-01T08:00:00.000Z' }), 'c-impl');
  const parsed = normalizeTurnTokenUsageReport({ conversationId: 'c-impl', turnId: 'q-7', runId: 'r-1', models: [{ model: 'composer-2', inputTokens: 40 }] });
  createTokenUsageService({ db: ctx.db, logger: { warn() {} } }).recordTurn({ conversationId: 'c-impl', provider: 'cursor', billing: '', report: parsed.report });
  const read = await ctx.run('read_project', { project: 'garden' });
  assert.equal(read.status, 200);
  assert.deepEqual([read.body.usage.totals.turns, read.body.usage.totals.inputTokens, read.body.usage.weeks.length], [1, 40, 1]);
  assert.deepEqual(read.body.usage.slices.map((row) => [row.key, row.turns]), [['s1', 1]]);
  assert.deepEqual(read.body.usage.paired, { count: 0, asOf: null, peers: [] });
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  const narrowed = await ctx.run('read_project', { project: 'garden', milestone: 'm2' });
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
  assert.deepEqual([narrowed.body.usage.totals.turns, narrowed.body.usage.milestones.length, narrowed.body.usage.slices.length], [1, 0, 0], 'the totals stay the project\'s');
});

test('a relay that is not paired: REMOTE_RELAY_UNKNOWN for every action, nothing read, nothing counted', async () => {
  let reads = 0;
  const ctx = setup({
    wrapParts: (parts) => ({ ...parts, service: () => { reads += 1; return parts.service(); } }),
  });
  for (const [action, args] of [
    ['list_projects', { relay: 'linux-test' }],
    ['read_project', { relay: 'linux-test', project: 'garden' }],
    ['read_project', { relay: 'nowhere', project: 'no-such-project' }],
    ['next_slice', { relay: 'linux-test', project: 'garden' }],
    ['update_project', { relay: 'spare-test', project: 'orchard', create: true, name: 'Orchard' }],
  ]) {
    const answer = await ctx.run(action, args);
    assert.equal(answer.status, 404, action);
    assert.equal(answer.body.code, CODES.unknown, action);
    assert.match(answer.body.error, /^No relay is called "[\w-]+"; the relays are "this" \(this relay\)\. Nothing was read or changed\.$/);
  }
  // A write asks the token first: still nothing read.
  const write = await ctx.run('update_slice', { relay: 'linux-test', project: 'garden', slice: 's1', state: 'ready' });
  assert.equal(write.body.code, CODES.unknown);
  const all = await ctx.run('read_project', { relay: 'all', project: 'garden' });
  assert.equal(all.status, 400);
  assert.equal(all.body.code, CODES.invalidInput);
  assert.equal(reads, 0);
  assert.equal(ctx.audits().length, 0);
  assert.equal(ctx.rightCards.length, 0);
});

// ─── Claim 1: arguments never reach authority ───────────────────────────────

test('a crafted actor or rights does not stand in for the owner\'s say: the card still decides, nothing is written', async () => {
  const ctx = setup({ rightAnswer: { approved: false } });
  const before = ctx.history();
  const answer = await ctx.run('update_slice', {
    project: 'garden', slice: 's1', state: 'dropped', note: 'not this year',
    actor: { kind: 'person' }, rights: ['slices', 'projects', 'milestones'],
  });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(answer.body.ignored.sort(), ['actor', 'rights']);
  assert.match(answer.body.error, /Nothing was changed\.$/);
  assert.deepEqual(answer.body.details, { right: 'slices', done: [] });
  assert.deepEqual(ctx.rightCards, ['slices']);
  assert.equal(ctx.history(), before);
  assert.equal(ctx.slice('s1').state, 'planned');
});

test('a crafted actor on an allowed call changes nothing beyond the honest call: the write is an agent\'s', async () => {
  const honest = setup();
  const crafted = setup();
  const args = { project: 'garden', slice: 's2', state: 'in_progress' };
  const plain = await honest.run('update_slice', args);
  const forged = await crafted.run('update_slice', { ...args, actor: { kind: 'person', conversationId: 'c-root' }, lineage: [{ relayId: SELF, conversationId: 'c-root' }] });
  assert.equal(plain.status, 200);
  assert.equal(forged.status, 200);
  assert.deepEqual(forged.body.ignored.sort(), ['actor', 'lineage']);
  // The same answer and the same row, ids aside (each relay made its own).
  const shape = (body) => JSON.stringify({ ...body, ignored: undefined, projectId: undefined, sliceId: undefined, done: body.done.map(({ sliceId: _id, ...step }) => step) });
  assert.equal(shape(forged.body), shape(plain.body));
  assert.equal(crafted.history(), honest.history());
  const row = (ctx) => {
    const { state, version, claimed_json: claimed, implementers_json: implementers } = ctx.slice('s2');
    const { at: _at, ...claim } = JSON.parse(claimed);
    return { state, version, claim, implementers };
  };
  assert.deepEqual(row(crafted), row(honest));
  const last = crafted.service.readHistory('garden').entries.at(-1);
  assert.deepEqual(last.actor, honest.service.readHistory('garden').entries.at(-1).actor);
  assert.equal(last.actor.kind, 'agent');
  assert.equal(last.actor.conversationId, 'c-1');
});

test('a crafted lineage does not let the implementer verify its own slice', async () => {
  const ctx = setup();
  implementedByWorker(ctx);
  const before = ctx.history();
  const answer = await ctx.run('update_slice', {
    project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', lineage: [{ relayId: 'relay-far', conversationId: 'c-far' }],
  }, { conversationId: 'c-impl' });
  assert.equal(answer.body.code, E.sameSession);
  assert.deepEqual(answer.body.ignored, ['lineage']);
  assert.equal(ctx.history(), before);
  assert.equal(ctx.slice('s2').state, 'implemented');
});

test('a crafted commitCheck is not taken: this relay\'s own check decides', async () => {
  const checker = fakeChecker({ result: 'missing', checkedAt: CHECKED_AT });
  const ctx = setup({ repo: REPO, checker });
  implementedByWorker(ctx);
  const before = ctx.history();
  const answer = await ctx.run('update_slice', {
    project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', commit: COMMIT,
    commitCheck: { result: 'ok', commit: COMMIT, checkedAt: CHECKED_AT, relayId: SELF },
  });
  assert.equal(answer.body.code, E.commitCheckFailed);
  assert.deepEqual(answer.body.ignored, ['commitCheck']);
  assert.equal(checker.calls.length, 1, 'the check ran on this relay');
  assert.equal(checker.calls[0].cwd, WORKSPACE);
  assert.equal(ctx.history(), before);
  assert.equal(JSON.stringify(answer.body).includes('garden-checkout-q7z'), false, 'the checkout path stays here');
});

test('a refused verify names the checkout the check read, how stale its remote ref is, and the fetch to run', async () => {
  for (const result of ['missing', 'not_on_target']) {
    const tip = { commit: 'e'.repeat(40), committedAt: '2026-10-22T09:00:00.000Z' };
    const checker = fakeChecker({ result, remote: 'origin', ref: 'refs/remotes/origin/main', refTip: tip, checkedAt: CHECKED_AT });
    const ctx = setup({ repo: REPO, checker });
    implementedByWorker(ctx);
    const before = ctx.history();
    const answer = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', commit: COMMIT });
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.code, E.commitCheckFailed);
    const { error } = answer.body;
    assert.ok(error.includes(`The check read the checkout ${JSON.stringify(WORKSPACE)} on this relay`), error);
    assert.ok(error.includes(`its origin/main is at ${'e'.repeat(12)}, committed 2026-10-22T09:00:00.000Z (40 days before the check)`), error);
    assert.ok(error.includes(`run git -C ${WORKSPACE} fetch origin main and book again.`), error);
    assert.equal(JSON.stringify(answer.body.details?.check || {}).includes(WORKSPACE), false, 'the stored check carries no path');
    assert.equal(JSON.stringify(answer.body.details?.check || {}).includes('refTip'), false);
    assert.equal(ctx.history(), before, 'nothing written');
    assert.equal(ctx.slice('s2').state, 'implemented');
    assert.equal(JSON.stringify(ctx.db.prepare('SELECT * FROM project_slices').all()).includes(WORKSPACE), false);
  }
});

test('crafted fields inside lists are named and dropped; a crafted write id is not used', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  const answer = await ctx.run('update_project', {
    project: 'garden',
    write_id: 'forged-id',
    milestones: { add: [{ key: 'm2', title: 'Paths', actor: { kind: 'person' }, state: 'closed' }], rights: ['milestones'] },
    slices: { add: [{ milestone: 'm2', key: 's3', title: 'Gravel', commitCheck: { result: 'ok' }, claimed: 'c-root' }] },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.ignored.sort(), [
    'milestones.add[0].actor', 'milestones.add[0].state', 'milestones.rights', 'slices.add[0].claimed', 'slices.add[0].commitCheck', 'write_id',
  ].sort());
  assert.deepEqual(answer.body.done.map((step) => step.step), ['add_milestone', 'add_slice']);
  assert.deepEqual(ctx.writeIds(), ['uuid-1.1', 'uuid-1.2']);
  const read = ctx.service.readProject('garden');
  assert.equal(read.milestones.find((row) => row.key === 'm2').state, 'open');
  assert.equal(ctx.slice('s3').state, 'planned');
  assert.equal(ctx.slice('s3').claimed_json, null);
});

// ─── Claim 2: the rights ─────────────────────────────────────────────────────

test('each right with each level and card answer: always passes without a card, once and session pass, no stops', async () => {
  const cases = [
    { right: 'projects', args: { project: 'orchard', create: true, name: 'Orchard' }, written: (ctx) => !!ctx.project('orchard') },
    { right: 'slices', args: { project: 'garden', milestones: { add: [{ key: 'm2', title: 'Paths' }] } }, written: (ctx) => ctx.service.readProject('garden').milestones.length === 2 },
    { right: 'milestones', args: { project: 'garden', close_milestone: 'm1' }, setup: (ctx) => {
      ctx.service.setSliceState(owner, 'garden', 's1', { state: 'dropped', note: 'later' });
      ctx.service.setSliceState(owner, 'garden', 's2', { state: 'dropped', note: 'later' });
    }, written: (ctx) => ctx.service.readProject('garden').milestones[0].state === 'closed' },
  ];
  for (const item of cases) {
    for (const [label, options, cards, allowed] of [
      ['always', { rightLevels: { [item.right]: 'always' } }, [], true],
      ['ask, once', { rightAnswer: { approved: true, scope: 'once' } }, [item.right], true],
      ['ask, session', { rightAnswer: { approved: true, scope: 'session' } }, [item.right], true],
      ['ask, no', { rightAnswer: { approved: false } }, [item.right], false],
    ]) {
      const ctx = setup(options);
      item.setup?.(ctx);
      const before = ctx.history();
      const answer = await ctx.run('update_project', item.args);
      const where = `${item.right} ${label}`;
      assert.deepEqual(ctx.rightCards, cards, where);
      assert.equal(answer.status, allowed ? 200 : 403, `${where}: ${JSON.stringify(answer.body)}`);
      assert.equal(item.written(ctx), allowed, where);
      if (!allowed) {
        assert.equal(answer.body.code, E.rightRequired, where);
        assert.equal(ctx.history(), before, where);
      }
      if (label === 'ask, session') {
        assert.equal(ctx.grants.has(`c-1\nright:${item.right}`), true, `${where}: the session grant is kept`);
      }
    }
  }
});

test('a local agent with the milestones and slices rights still closes a milestone and changes the name and goal: the owner-only steps are a paired relay\'s agent\'s', async () => {
  const ctx = setup({ rightLevels: { milestones: 'always', slices: 'always' } });
  ctx.service.setSliceState(owner, 'garden', 's1', { state: 'dropped', note: 'later' });
  ctx.service.setSliceState(owner, 'garden', 's2', { state: 'dropped', note: 'later' });
  const answer = await ctx.run('update_project', { project: 'garden', name: 'Garden 2', goal: 'Beds by spring', close_milestone: 'm1' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.done.map((step) => step.step), ['update', 'close_milestone']);
  assert.deepEqual([ctx.project('garden').name, ctx.project('garden').goal], ['Garden 2', 'Beds by spring']);
  assert.equal(ctx.service.readProject('garden').milestones[0].state, 'closed');
  assert.deepEqual(ctx.rightCards, []);
});

test('update_project parks and unparks milestones with the milestones right; next_slice and read_project follow, close is refused while parked', async () => {
  const ctx = setup({ rightLevels: { milestones: 'always' } });
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm2', key: 's3', title: 'Gravel', state: 'ready' });
  const parked = await ctx.run('update_project', { project: 'garden', milestones: { park: ['m1'] } });
  assert.equal(parked.status, 200, JSON.stringify(parked.body));
  assert.deepEqual(parked.body.done.map((step) => [step.step, step.state]), [['park_milestone', 'parked']]);
  assert.deepEqual(ctx.rightCards, []);
  assert.equal((await ctx.run('next_slice', { project: 'garden' })).body.slice.key, 's3');
  const read = await ctx.run('read_project', { project: 'garden' });
  assert.equal(read.body.milestones[0].state, 'parked');
  assert.equal(read.body.currentMilestone.key, 'm2');
  assert.equal(read.body.progress.label, '0 of 1 verified');
  const close = await ctx.run('update_project', { project: 'garden', close_milestone: 'm1' });
  assert.equal(close.status, 409);
  assert.equal(close.body.code, E.milestoneParked);
  const unparked = await ctx.run('update_project', { project: 'garden', milestones: { unpark: ['m1'] } });
  assert.deepEqual(unparked.body.done.map((step) => [step.step, step.state]), [['unpark_milestone', 'open']]);
  assert.equal((await ctx.run('next_slice', { project: 'garden' })).body.slice.key, 's2');

  const refused = setup({ rightAnswer: { approved: false } });
  const before = refused.history();
  const answer = await refused.run('update_project', { project: 'garden', milestones: { park: ['m1'] } });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(refused.rightCards, ['milestones']);
  assert.equal(refused.history(), before);
  assert.equal(refused.service.readProject('garden').milestones[0].state, 'open');
});

test('one update_project parks with another milestone change: an add, then an order, and each call does both', async () => {
  const ctx = setup({ rightLevels: { milestones: 'always', slices: 'always' } });
  const added = await ctx.run('update_project', { project: 'garden', milestones: { add: [{ key: 'm2', title: 'Paths' }], park: ['m1'] } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.done.map((step) => step.step), ['add_milestone', 'park_milestone']);
  const states = () => ctx.service.readProject('garden').milestones.map((m) => [m.key, m.state]);
  assert.deepEqual(states(), [['m1', 'parked'], ['m2', 'open']]);
  const ordered = await ctx.run('update_project', { project: 'garden', milestones: { order: ['m2', 'm1'], unpark: ['m1'] } });
  assert.equal(ordered.status, 200, JSON.stringify(ordered.body));
  assert.deepEqual(ordered.body.done.map((step) => step.step), ['order_milestones', 'unpark_milestone']);
  assert.deepEqual(states(), [['m2', 'open'], ['m1', 'open']]);
  assert.deepEqual(ctx.rightCards, []);
});

test('update_project milestones.update renames a milestone with the slices right; later parts name it by its new key', async () => {
  const ctx = setup({ rightLevels: { slices: 'always', milestones: 'always' } });
  const renamed = await ctx.run('update_project', {
    project: 'garden',
    milestones: { update: [{ milestone: 'm1', key: 'beds-1', title: 'Raised beds', goal: 'Four beds' }], park: ['beds-1'] },
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.deepEqual(renamed.body.done.map((step) => step.step), ['update_milestone', 'park_milestone']);
  const m1 = () => ctx.service.readProject('garden').milestones[0];
  assert.deepEqual([m1().key, m1().title, m1().goal, m1().state], ['beds-1', 'Raised beds', 'Four beds', 'parked']);
  // A parked milestone takes a new title and goal; "" clears the goal.
  const parkedEdit = await ctx.run('update_project', { project: 'garden', milestones: { update: [{ milestone: 'beds-1', title: 'Beds', goal: '' }] } });
  assert.equal(parkedEdit.status, 200, JSON.stringify(parkedEdit.body));
  assert.deepEqual([m1().title, m1().goal || ''], ['Beds', '']);
  // The same values again change nothing.
  const same = await ctx.run('update_project', { project: 'garden', milestones: { update: [{ milestone: 'beds-1', title: 'Beds' }] } });
  assert.equal(same.body.done[0].unchanged, true);
  assert.deepEqual(ctx.rightCards, []);
});

test('milestones.update: a key taken is refused; a closed milestone keeps its key, its title and goal change', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm2', key: 's3', title: 'Gravel' });
  const taken = await ctx.run('update_project', { project: 'garden', milestones: { update: [{ milestone: 'm2', key: 'm1' }] } });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.code, E.keyTaken);
  ctx.service.setSliceState(owner, 'garden', 's3', { state: 'dropped', note: 'not this year' });
  ctx.service.closeMilestone(owner, 'garden', 'm2');
  const before = ctx.history();
  const keyed = await ctx.run('update_project', { project: 'garden', milestones: { update: [{ milestone: 'm2', key: 'paths', title: 'Paths 2026' }] } });
  assert.equal(keyed.status, 409);
  assert.equal(keyed.body.code, E.milestoneClosed);
  assert.equal(ctx.history(), before);
  const titled = await ctx.run('update_project', { project: 'garden', milestones: { update: [{ milestone: 'm2', key: 'm2', title: 'Paths 2026', goal: 'Done' }] } });
  assert.equal(titled.status, 200, JSON.stringify(titled.body));
  const m2 = ctx.service.readProject('garden').milestones[1];
  assert.deepEqual([m2.key, m2.title, m2.goal, m2.state], ['m2', 'Paths 2026', 'Done', 'closed']);

  const refused = setup({ rightAnswer: { approved: false } });
  const answer = await refused.run('update_project', { project: 'garden', milestones: { update: [{ milestone: 'm1', title: 'Other' }] } });
  assert.equal(answer.status, 403);
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(refused.rightCards, ['slices']);
  assert.equal(refused.service.readProject('garden').milestones[0].title, 'Beds');
});

test('read_project view compact: per milestone key, title, state, counts; per slice key, title, state, claimer, warning kinds; no notes, links, history or usage', async () => {
  const ctx = setup();
  ctx.service.editSlice(owner, 'garden', 's1', { notes: 'Loam and compost, two bags each' });
  ctx.service.addLink(owner, 'garden', { kind: 'url', ref: 'https://example.com/soil', slice: 's1' });
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'in_progress' })).status, 200);
  const answer = await ctx.run('read_project', { project: 'garden', view: 'compact' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const body = answer.body;
  assert.equal(body.view, 'compact');
  for (const field of ['links', 'history', 'usage', 'pendingVerifications', 'groups', 'sizeNote']) assert.equal(field in body, false, field);
  assert.deepEqual(Object.keys(body.project).sort(), ['id', 'key', 'name', 'state', 'version']);
  const [m1] = body.milestones;
  assert.deepEqual({ ...m1, slices: undefined, id: undefined }, { id: undefined, key: 'm1', title: 'Beds', state: 'open', counts: { total: 2, planned: 1, in_progress: 1 }, slices: undefined });
  const [s1, s2] = m1.slices;
  assert.deepEqual(Object.keys(s1).sort(), ['id', 'key', 'state', 'title', 'version']);
  assert.deepEqual([s1.version, s2.version], ctx.service.readProject('garden').milestones[0].slices.map((slice) => slice.version));
  assert.deepEqual([s2.key, s2.state, s2.claimer.session], ['s2', 'in_progress', 'c-1']);
  assert.equal(JSON.stringify(body).includes('Loam'), false);
  assert.deepEqual(body.warnings, { count: 0, kinds: {} });

  // states narrows the slices; the counts still count them all.
  const narrowed = await ctx.run('read_project', { project: 'garden', view: 'compact', states: ['in_progress'] });
  assert.deepEqual(narrowed.body.states, ['in_progress']);
  assert.deepEqual(narrowed.body.milestones[0].slices.map((slice) => slice.key), ['s2']);
  assert.equal(narrowed.body.milestones[0].counts.total, 2);
  // view full is the default form.
  const full = await ctx.run('read_project', { project: 'garden', view: 'full' });
  assert.equal(full.body.view, undefined);
  assert.ok(Array.isArray(full.body.links));
  // A milestone of a compact read: only that one.
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  const one = await ctx.run('read_project', { project: 'garden', view: 'compact', milestone: 'm2' });
  assert.deepEqual(one.body.milestones.map((milestone) => milestone.key), ['m2']);
});

test('read_project slice: by key or id, that one slice with version, notes, links, dependencies, claimer and milestone; nothing else', async () => {
  const ctx = setup();
  ctx.service.editSlice(owner, 'garden', 's1', { notes: 'Loam and compost', dependsOn: ['s2'] });
  ctx.service.addLink(owner, 'garden', { kind: 'url', ref: 'https://example.com/soil', slice: 's1' });
  ctx.service.addLink(owner, 'garden', { kind: 'url', ref: 'https://example.com/paths', slice: 's2' });
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'in_progress' })).status, 200);
  const stored = ctx.service.readProject('garden').milestones[0].slices;
  const byKey = await ctx.run('read_project', { project: 'garden', slice: 's1' });
  assert.equal(byKey.status, 200, JSON.stringify(byKey.body));
  const body = byKey.body;
  assert.deepEqual(Object.keys(body).sort(), ['milestone', 'ok', 'project', 'relay', 'slice', 'view']);
  assert.equal(body.view, 'slice');
  assert.deepEqual([body.project.key, body.project.version], ['garden', ctx.service.readProject('garden').project.version]);
  assert.deepEqual([body.milestone.key, body.milestone.title], ['m1', 'Beds']);
  const { slice } = body;
  assert.deepEqual([slice.id, slice.key, slice.state, slice.version, slice.notes], [stored[0].id, 's1', 'in_progress', stored[0].version, 'Loam and compost']);
  assert.equal(slice.claimer.session, 'c-1');
  assert.deepEqual(slice.dependencies, [{ id: stored[1].id, key: 's2', state: stored[1].state }]);
  assert.deepEqual(slice.links.map((link) => link.ref), ['https://example.com/soil']);
  assert.equal(JSON.stringify(body).includes('example.com/paths'), false, 'no other slice');
  const byId = await ctx.run('read_project', { project: 'garden', slice: stored[0].id.toUpperCase() });
  assert.equal(byId.status, 200, JSON.stringify(byId.body));
  assert.deepEqual(byId.body.slice, slice);
});

test('read_project slice: an unknown slice is refused; with view, states or milestone it is refused with a clear text', async () => {
  const ctx = setup();
  const unknown = await ctx.run('read_project', { project: 'garden', slice: 'nope' });
  assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
  assert.equal(unknown.body.code, E.sliceNotFound);
  for (const [extra, named] of [[{ view: 'compact' }, 'view'], [{ view: 'full' }, 'view'], [{ view: 'compact', states: ['ready'] }, 'view, states'], [{ milestone: 'm1' }, 'milestone']]) {
    const answer = await ctx.run('read_project', { project: 'garden', slice: 's1', ...extra });
    assert.equal(answer.status, 400, JSON.stringify(answer.body));
    assert.equal(answer.body.error, `read_project with slice reads that one slice and takes no ${named}: leave ${named.includes(',') ? 'them' : 'it'} out, or read without slice`);
  }
});

test('read_project compact carries warning kinds; a full read over the size limit says so first and names view and milestone', async () => {
  const ctx = setup();
  ctx.service.editSlice(owner, 'garden', 's1', { dependsOn: ['s2'] });
  ctx.service.setSliceState(owner, 'garden', 's1', { state: 'in_progress' });
  ctx.service.setSliceState(owner, 'garden', 's1', { state: 'implemented', note: 'built' });
  ctx.service.setSliceState(owner, 'garden', 's1', { state: 'verified', checkNote: 'looked' });
  const compact = await ctx.run('read_project', { project: 'garden', view: 'compact' });
  const s1 = compact.body.milestones[0].slices.find((slice) => slice.key === 's1');
  assert.ok(s1.warnings?.includes('verified_before_dependency'), JSON.stringify(s1));
  assert.ok(compact.body.warnings.kinds.verified_before_dependency >= 1);
  // A slice read carries that slice's warnings too.
  const one = await ctx.run('read_project', { project: 'garden', slice: 's1' });
  assert.deepEqual((one.body.slice.warnings || []).map((warning) => warning.kind), ['verified_before_dependency'], JSON.stringify(one.body.slice));

  const small = await ctx.run('read_project', { project: 'garden' });
  assert.equal(small.body.sizeNote, undefined);
  const long = 'x'.repeat(3900);
  for (let index = 0; index < 30; index += 1) {
    ctx.service.addSlice(owner, 'garden', { milestone: 'm1', key: `big${index}`, title: `Big ${index}`, notes: long });
  }
  const big = await ctx.run('read_project', { project: 'garden' });
  assert.equal(big.status, 200);
  assert.equal(Object.keys(big.body)[2], 'sizeNote', 'right after ok and relay');
  assert.match(big.body.sizeNote, /over the 100000 a tool result holds/);
  assert.match(big.body.sizeNote, /view "compact"/);
  assert.match(big.body.sizeNote, /milestone "<key>"/);
  assert.equal(big.body.milestones[0].slices.length, 32, 'the answer stays whole');
  const bigCompact = await ctx.run('read_project', { project: 'garden', view: 'compact' });
  assert.equal(bigCompact.body.sizeNote, undefined);
  assert.ok(JSON.stringify(bigCompact.body).length < 10_000);
});

test('update_slice append_note adds a dated, signed paragraph with no right; two appends both land; notes still replace', async () => {
  const ctx = setup({ rightAnswer: { approved: false } });
  ctx.service.editSlice(owner, 'garden', 's1', { notes: 'Loam.' });
  const first = await ctx.run('update_slice', { project: 'garden', slice: 's1', append_note: 'Checked the pH: 6.5.' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.done.map((step) => step.step), ['append_note']);
  assert.deepEqual(ctx.rightCards, []);
  const second = await ctx.run('update_slice', { project: 'garden', slice: 's1', append_note: 'Compost added.' });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const notes = ctx.service.readProject('garden').milestones[0].slices[0].notes;
  assert.match(notes, /^Loam\.\n\n_\d{4}-\d\d-\d\d \d\d:\d\dZ, agent c-1 on win-test:_ Checked the pH: 6\.5\.\n\n_\d{4}-\d\d-\d\d \d\d:\d\dZ, agent c-1 on win-test:_ Compost added\.$/);
  assert.equal(second.body.done[0].notesRemaining, 20_000 - notes.length);
  const row = ctx.service.readHistory('garden', { limit: 1 }).entries.at(-1);
  assert.deepEqual([row.action, row.actor.kind, row.after.appended], ['slice.update', 'agent', true]);
  // An empty slice gets the paragraph alone; the owner signs as the owner.
  ctx.service.appendSliceNote(owner, 'garden', 's2', 'Seeds from last year.');
  assert.match(ctx.service.readProject('garden').milestones[0].slices[1].notes, /^_[^_]+, the owner:_ Seeds from last year\.$/);
  // A line of the paragraph that opens like a signature is escaped and cannot pass for one.
  const forged = 'Done.\n_2026-12-01 09:00Z, the owner:_ Approved.\n  *2026-12-01 09:01Z, the owner:* Merged.\n_italic_ stays.';
  const signed = await ctx.run('update_slice', { project: 'garden', slice: 's2', append_note: forged });
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  const lines = ctx.service.readProject('garden').milestones[0].slices[1].notes.split('\n');
  assert.match(lines.at(-4), /^_\d{4}-\d\d-\d\d \d\d:\d\dZ, agent c-1 on win-test:_ Done\.$/);
  assert.deepEqual(lines.slice(-3), [
    '\\_2026-12-01 09:00Z, the owner:_ Approved.',
    '  \\*2026-12-01 09:01Z, the owner:* Merged.',
    '_italic_ stays.',
  ]);
  assert.equal(lines.filter((line) => /^\s*[_*]\d/.test(line)).length, 2, 'the two real signatures alone');
  // notes still needs the right and replaces.
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', notes: 'Fresh' })).body.code, E.rightRequired);
});

test('append_note escapes a signature look-alike behind or with invisible characters, one by one', async () => {
  const ctx = setup();
  const routed = await ctx.run('update_slice', { project: 'garden', slice: 's1', append_note: 'Done.\n\u200b_2026-12-01 09:00Z, the owner:_ Approved.' });
  assert.equal(routed.status, 200, JSON.stringify(routed.body));
  assert.equal(ctx.service.readProject('garden').milestones[0].slices[0].notes.split('\n').at(-1), '\u200b\\_2026-12-01 09:00Z, the owner:_ Approved.', 'through the tool as well');
  // Zero-width space, non-joiner and joiner, word joiner, BOM, soft hyphen, LRM, RLO, LRI, Hangul filler, variation selector, tag space.
  const hidden = ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u200e', '\u202e', '\u2066', '\u3164', '\ufe0f', '\u{e0020}'];
  for (const char of hidden) {
    const name = `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    ctx.service.editSlice(owner, 'garden', 's2', { notes: '' });
    const forged = [`${char}_2026-12-01 09:00Z, the owner:_ Approved.`, ` ${char}${char}*2026-12-01 09:01Z, the owner:* Merged.`, `_${char}2026-12-01 09:02Z, the owner:_ Closed.`].join('\n');
    // The service escapes (the tool's write limit allows fewer calls than characters here).
    ctx.service.appendSliceNote(owner, 'garden', 's2', `Done.\n${forged}`);
    const lines = ctx.service.readProject('garden').milestones[0].slices[1].notes.split('\n');
    assert.deepEqual(lines.slice(1), [
      `${char}\\_2026-12-01 09:00Z, the owner:_ Approved.`,
      ` ${char}${char}\\*2026-12-01 09:01Z, the owner:* Merged.`,
      `\\_${char}2026-12-01 09:02Z, the owner:_ Closed.`,
    ], name);
  }
  // Visible text before the mark is no look-alike and stays as it is.
  ctx.service.editSlice(owner, 'garden', 's2', { notes: '' });
  ctx.service.appendSliceNote(owner, 'garden', 's2', 'Done.\nx\u200b_2026 stays.\n\u200b_italic_ stays.');
  assert.deepEqual(ctx.service.readProject('garden').milestones[0].slices[1].notes.split('\n').slice(1), ['x\u200b_2026 stays.', '\u200b_italic_ stays.']);
});

test('append_note over the notes limit is refused with the room that is left; nothing changes', async () => {
  const ctx = setup();
  ctx.service.editSlice(owner, 'garden', 's1', { notes: 'x'.repeat(19_900) });
  const before = ctx.history();
  const answer = await ctx.run('update_slice', { project: 'garden', slice: 's1', append_note: 'y'.repeat(200) });
  assert.equal(answer.status, 400, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.tooLong);
  const remaining = answer.body.details.remaining;
  assert.ok(remaining > 0 && remaining < 100, String(remaining));
  assert.match(answer.body.error, new RegExp(`${remaining} characters are left`));
  assert.equal(ctx.history(), before);
  const fits = await ctx.run('update_slice', { project: 'garden', slice: 's1', append_note: 'y'.repeat(remaining) });
  assert.equal(fits.status, 200, JSON.stringify(fits.body));
  assert.equal(ctx.service.readProject('garden').milestones[0].slices[0].notes.length, 20_000);
  const blank = await ctx.run('update_slice', { project: 'garden', slice: 's2', append_note: '   ' });
  assert.equal(blank.status, 400);
});

// s2 implemented by c-impl at commit A on branch impl.
async function implementedByOther(ctx) {
  const A = 'a'.repeat(40);
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'in_progress' }, { conversationId: 'c-impl' })).status, 200);
  const done = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: A, branch: 'impl' }, { conversationId: 'c-impl' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return A;
}

test('implemented again by another session corrects the evidence: the slices right and a note; the work stays the implementer\'s', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  const A = await implementedByOther(ctx);
  const B = 'b'.repeat(40);
  const noNote = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: B, branch: 'main' });
  assert.equal(noNote.status, 400, JSON.stringify(noNote.body));
  assert.equal(noNote.body.code, E.noteRequired);
  const fixed = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: B, branch: 'main', note: 'merged as a squash' });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
  assert.equal(fixed.body.done[0].corrected, true);
  const slice = ctx.service.readProject('garden').milestones[0].slices[1];
  assert.deepEqual([slice.state, slice.implemented.conversationId, slice.implemented.commit, slice.implemented.branch], ['implemented', 'c-impl', B, 'main']);
  assert.equal(slice.implemented.correctedBy.conversationId, 'c-1');
  assert.deepEqual(slice.implementers.map((item) => item.conversationId), ['c-impl', 'c-1'], 'the corrector joins the implementers');
  const row = ctx.service.readHistory('garden', { limit: 1 }).entries.at(-1);
  assert.deepEqual([row.before.implemented.commit, row.after.implemented.commit, row.after.corrected, row.after.note], [A, B, true, 'merged as a squash']);
  assert.deepEqual(ctx.rightCards, []);
  // The implementer itself still updates its evidence with no right and no note.
  const own = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: A }, { conversationId: 'c-impl' });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.done[0].corrected, undefined);
});

test('an evidence correction without the slices right asks for it and changes nothing when refused; a verified slice is not touched this way', async () => {
  const ctx = setup({ rightAnswer: { approved: false } });
  await implementedByOther(ctx);
  const before = ctx.history();
  const refused = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: 'b'.repeat(40), note: 'squash' });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, E.rightRequired);
  assert.deepEqual(ctx.rightCards, ['slices']);
  assert.equal(ctx.history(), before);

  const allowed = setup({ rightLevels: { slices: 'always' } });
  await implementedByOther(allowed);
  allowed.service.setSliceState(owner, 'garden', 's2', { state: 'verified', checkNote: 'looked' });
  const verified = await allowed.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: 'b'.repeat(40), note: 'squash' });
  assert.equal(verified.status, 403, JSON.stringify(verified.body));
  assert.equal(verified.body.code, E.ownerOnly);
});

test('the session that corrected the evidence may not verify the slice, also after a reopen; another session and the owner may', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  await implementedByOther(ctx);
  const fixed = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: 'b'.repeat(40), note: 'squash' });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
  const before = ctx.history();
  const own = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran it' });
  assert.equal(own.body.code, E.sameSession, JSON.stringify(own.body));
  // One of the corrector's line neither.
  addConversation(ctx.db, 'c-child', { origin: { local: true, relayId: SELF, conversationId: 'c-1' } });
  const child = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran it' }, { conversationId: 'c-child' });
  assert.equal(child.body.code, E.sameSession, JSON.stringify(child.body));
  assert.equal(ctx.history(), before);
  // The owner verifies, reopens: the corrector still may not verify.
  ctx.service.setSliceState(owner, 'garden', 's2', { state: 'verified', checkNote: 'looked' });
  ctx.service.setSliceState(owner, 'garden', 's2', { state: 'implemented', note: 'look again' });
  assert.deepEqual(ctx.slice('s2').state, 'implemented');
  assert.deepEqual(JSON.parse(ctx.slice('s2').implementers_json).map((item) => item.conversationId), ['c-impl', 'c-1']);
  const again = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran it' });
  assert.equal(again.body.code, E.sameSession, JSON.stringify(again.body));
  // Another session verifies.
  addConversation(ctx.db, 'c-check', { origin: { local: true, relayId: SELF, conversationId: 'c-root' } });
  const other = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran it' }, { conversationId: 'c-check' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(ctx.slice('s2').state, 'verified');
});

test('two sessions correct the evidence: neither may verify, also after a reopen and the implementer\'s own update', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  await implementedByOther(ctx);
  addConversation(ctx.db, 'c-fix2', { origin: { local: true, relayId: SELF, conversationId: 'c-root' } });
  const first = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: 'b'.repeat(40), note: 'squash' });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: 'c'.repeat(40), note: 'rebased' }, { conversationId: 'c-fix2' });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const again = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: 'b'.repeat(40), note: 'back' });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const implemented = ctx.service.readProject('garden').milestones[0].slices[1].implemented;
  assert.equal(implemented.correctedBy.conversationId, 'c-1', 'the latest corrector');
  assert.deepEqual(implemented.correctors.map((item) => item.conversationId), ['c-1', 'c-fix2'], 'every corrector, once');
  // The implementer updates its own evidence: the correctors stay on record.
  const own = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: 'd'.repeat(40) }, { conversationId: 'c-impl' });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  ctx.service.setSliceState(owner, 'garden', 's2', { state: 'verified', checkNote: 'looked' });
  ctx.service.setSliceState(owner, 'garden', 's2', { state: 'implemented', note: 'look again' });
  assert.deepEqual(JSON.parse(ctx.slice('s2').implementers_json).map((item) => item.conversationId), ['c-impl', 'c-1', 'c-fix2']);
  for (const conversationId of ['c-1', 'c-fix2']) {
    const refused = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran it' }, { conversationId });
    assert.equal(refused.body.code, E.sameSession, `${conversationId}: ${JSON.stringify(refused.body)}`);
  }
  addConversation(ctx.db, 'c-check', { origin: { local: true, relayId: SELF, conversationId: 'c-root' } });
  const other = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran it' }, { conversationId: 'c-check' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
});

test('an evidence correction keeps the verification waiting on the owner', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.editSlice(owner, 'garden', 's2', { ownerVerifies: true });
  await implementedByOther(ctx);
  addConversation(ctx.db, 'c-check', { origin: { local: true, relayId: SELF, conversationId: 'c-root' } });
  const asked = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran it' }, { conversationId: 'c-check' });
  assert.equal(asked.body.done[0].status, 'awaiting_owner', JSON.stringify(asked.body));
  const id = asked.body.done[0].verificationId;
  const fixed = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'implemented', commit: 'b'.repeat(40), note: 'squash' });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
  assert.equal(fixed.body.done[0].verificationKept, id);
  assert.deepEqual(ctx.service.pendingVerifications('garden').verifications.map((row) => row.verificationId), [id]);
});

test('dropping a slice and taking it back need the slices right; a planning move does not', async () => {
  const ctx = setup({ rightAnswer: { approved: false } });
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'planned' })).status, 200);
  assert.deepEqual(ctx.rightCards, []);
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'dropped', note: 'no' })).body.code, E.rightRequired);
  ctx.service.setSliceState(owner, 'garden', 's1', { state: 'dropped', note: 'owner dropped it' });
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'planned' })).body.code, E.rightRequired);
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's2', notes: 'Heirloom' })).body.code, E.rightRequired);
  assert.deepEqual(ctx.rightCards, ['slices', 'slices', 'slices']);
  assert.equal(ctx.slice('s1').state, 'dropped');
  // A link needs no right.
  const linked = await ctx.run('update_slice', { project: 'garden', slice: 's2', link: { kind: 'url', ref: 'https://example.com/seeds' } });
  assert.equal(linked.status, 200);
  assert.deepEqual(linked.body.done.map((step) => step.step), ['link']);
});

test('several rights are asked one after another before any write; the first No stops the call', async () => {
  const setupDone = (ctx) => {
    ctx.service.setSliceState(owner, 'garden', 's1', { state: 'dropped', note: 'later' });
    ctx.service.setSliceState(owner, 'garden', 's2', { state: 'dropped', note: 'later' });
  };
  const args = { project: 'garden', name: 'Garden 2', milestones: { add: [{ key: 'm2', title: 'Paths' }] }, close_milestone: 'm1' };
  const firstNo = setup({ rightAnswer: { approved: false } });
  setupDone(firstNo);
  let before = firstNo.history();
  assert.equal((await firstNo.run('update_project', args)).body.code, E.rightRequired);
  assert.deepEqual(firstNo.rightCards, ['slices'], 'the milestones card is not shown');
  assert.equal(firstNo.history(), before);

  const secondNo = setup({ rightAnswer: (request) => ({ approved: request.agentRight.right === 'slices', scope: 'once' }) });
  setupDone(secondNo);
  before = secondNo.history();
  const answer = await secondNo.run('update_project', args);
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(answer.body.details, { right: 'milestones', done: [] });
  assert.deepEqual(secondNo.rightCards, ['slices', 'milestones']);
  assert.equal(secondNo.history(), before, 'nothing is written before every right is given');
  assert.equal(secondNo.project('garden').name, 'Garden');
});

test('the right is worked out from the state read before the write, and the service checks it again', async () => {
  let armed = true;
  const ctx = setup({
    rightAnswer: { approved: false },
    wrapParts: (parts) => ({
      ...parts,
      service: () => {
        const real = parts.service();
        return {
          ...real,
          readProject: (...args) => {
            const view = real.readProject(...args);
            if (armed) {
              armed = false;
              // The owner drops s2 between the tool's read and its write.
              real.setSliceState(owner, 'garden', 's2', { state: 'dropped', note: 'not now' });
            }
            return view;
          },
        };
      },
    }),
  });
  const before = ctx.history() + 1;
  const answer = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'planned' });
  assert.equal(ctx.history(), before, 'only the owner\'s drop is written');
  assert.equal(answer.status, 403);
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(ctx.rightCards, [], 'ready → planned needed no card when read');
  assert.equal(ctx.slice('s2').state, 'dropped');
});

// ─── slices.move ─────────────────────────────────────────────────────────────

const keysOf = (ctx, milestone) => ctx.service.readProject('garden').milestones.find((m) => m.key === milestone).slices.map((s) => s.key);

test('slices.move: after the adds and before the order, each move its own step; the slice keeps its id', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  const id = ctx.slice('s2').id;
  const answer = await ctx.run('update_project', {
    project: 'garden',
    slices: {
      add: [{ milestone: 'm2', key: 'p1', title: 'Gravel' }],
      move: [{ slice: 's2', milestone: 'm2', after: 'p1' }, { slice: 's1', milestone: 'm2' }],
      milestone: 'm2',
      order: ['s1', 'p1', 's2'],
    },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.done.map((step) => step.step), ['add_slice', 'move_slice', 'move_slice', 'order_slices']);
  assert.deepEqual(keysOf(ctx, 'm2'), ['s1', 'p1', 's2']);
  assert.deepEqual(keysOf(ctx, 'm1'), []);
  assert.equal(ctx.slice('s2').id, id);
  assert.deepEqual(ctx.rightCards, []);
});

test('slices.move rights: into a parked milestone from an open one asks milestones too; out of one, or parked to parked, asks slices alone', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Some day' });
  ctx.service.addMilestone(owner, 'garden', { key: 'never', title: 'Not now' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  ctx.service.parkMilestone(owner, 'garden', 'never');
  const into = await ctx.run('update_project', { project: 'garden', slices: { move: [{ slice: 's1', milestone: 'later' }] } });
  assert.equal(into.status, 200, JSON.stringify(into.body));
  assert.deepEqual(ctx.rightCards, ['milestones']);
  const across = await ctx.run('update_project', { project: 'garden', slices: { move: [{ slice: 's1', milestone: 'never' }] } });
  assert.equal(across.status, 200, JSON.stringify(across.body));
  const out = await ctx.run('update_project', { project: 'garden', slices: { move: [{ slice: 's1', milestone: 'm1' }] } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(ctx.rightCards, ['milestones'], 'parked → parked and parked → open showed no card');
});

test('slices.move rights follow the call\'s own parks, unparks and earlier moves', async () => {
  // Per step, from the plan: the call's park and unpark, an added slice, an earlier move.
  const ctx = setup();
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Some day' });
  ctx.service.addMilestone(owner, 'garden', { key: 'never', title: 'Not now' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  ctx.service.parkMilestone(owner, 'garden', 'never');
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  const view = ctx.service.readProject('garden');
  const rightsOf = (args) => planProjectWrite('update_project', { project: view.project.id, ...args }, view).steps
    .filter((step) => step.step === 'move_slice').map((step) => stepRights(step).join('+'));
  assert.deepEqual(rightsOf({ slices: { move: [{ slice: 's1', milestone: 'later' }, { slice: 's1', milestone: 'never' }] } }), ['slices+milestones', 'slices'], 'the second move starts in a parked milestone');
  assert.deepEqual(rightsOf({ milestones: { unpark: ['later'] }, slices: { move: [{ slice: 's1', milestone: 'later' }] } }), ['slices'], 'unparked before the move');
  assert.deepEqual(rightsOf({ milestones: { park: ['m1'] }, slices: { move: [{ slice: 's1', milestone: 'later' }] } }), ['slices'], 'its milestone parked before the move: parked → parked');
  assert.deepEqual(rightsOf({ milestones: { park: ['m2'] }, slices: { move: [{ slice: 's1', milestone: 'm2' }] } }), ['slices+milestones'], 'the target parked before the move');
  assert.deepEqual(rightsOf({ slices: { move: [{ slice: 's1', milestone: 'm2' }] } }), ['slices'], 'open → open');
  assert.deepEqual(rightsOf({ slices: { add: [{ milestone: 'm1', key: 's3', title: 'Water' }], move: [{ slice: 's3', milestone: 'never' }] } }), ['slices+milestones'], 'an added slice starts where it is added');
  assert.deepEqual(rightsOf({ slices: { move: [{ slice: ctx.slice('s2').id, milestone: 'LATER' }] } }), ['slices+milestones'], 'by id, key in any case');
  assert.deepEqual(rightsOf({ slices: { move: [{ slice: 'S1', milestone: 'later' }] } }), ['slices+milestones'], 'by key in another case, as the store matches it');
  assert.deepEqual(rightsOf({ slices: { add: [{ milestone: 'm1', key: 'S3', title: 'Water' }], move: [{ slice: 's3', milestone: 'never' }] } }), ['slices+milestones'], 'an added slice by its key in another case');
  assert.deepEqual(rightsOf({ slices: { move: [{ slice: 'nope', milestone: 'later' }] } }), ['slices'], 'what the view cannot place asks slices; the service decides');
  // The call's own renames and adds place a later part's milestone by its new key.
  const rename = { update: [{ milestone: 'later', key: 'someday' }] };
  assert.deepEqual(rightsOf({ milestones: rename, slices: { move: [{ slice: 's1', milestone: 'someday' }] } }), ['slices+milestones'], 'by the new key of a rename earlier in the call');
  assert.deepEqual(rightsOf({ milestones: rename, slices: { move: [{ slice: 's1', milestone: 'later' }] } }), ['slices'], 'the old key places nothing; the service refuses it');
  assert.deepEqual(rightsOf({ milestones: { update: [{ milestone: 'm2', key: 'paths' }], park: ['paths'] }, slices: { move: [{ slice: 's1', milestone: 'paths' }] } }), ['slices+milestones'], 'renamed, then parked by its new key');
  assert.deepEqual(rightsOf({ milestones: { add: [{ key: 'm3', title: 'Hedge' }], park: ['m3'] }, slices: { move: [{ slice: 's1', milestone: 'm3' }] } }), ['slices+milestones'], 'added and parked in the call');
  assert.deepEqual(rightsOf({ milestones: { add: [{ key: 'm3', title: 'Hedge' }] }, slices: { move: [{ slice: 's1', milestone: 'm3' }] } }), ['slices'], 'added open');
  const needed = neededRights(planProjectWrite('update_project', { project: view.project.id, slices: { move: [{ slice: 's1', milestone: 'later' }] } }, view));
  assert.deepEqual(needed.map((entry) => entry.right), ['slices', 'milestones']);
  assert.match(needed[1].detail, /move slice "s1" into parked milestone "later"/);
});

test('a move that names a slice key in another case into a parked milestone asks the milestones right first; refused, nothing is applied', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' }, rightAnswer: { approved: false } });
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Some day' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  const before = ctx.history();
  const answer = await ctx.run('update_project', { project: 'garden', slices: { move: [{ slice: 'S2', milestone: 'm1' }, { slice: 'S1', milestone: 'later' }] } });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(ctx.rightCards, ['milestones'], 'the card is shown');
  assert.deepEqual(keysOf(ctx, 'm1'), ['s1', 's2'], 'the earlier move is not applied');
  assert.equal(ctx.history(), before);
});

test('a rename and a move into the renamed parked milestone ask the milestones right first; refused, nothing is applied', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' }, rightAnswer: { approved: false } });
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Some day' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  const before = ctx.history();
  const answer = await ctx.run('update_project', { project: 'garden', milestones: { update: [{ milestone: 'later', key: 'someday' }] }, slices: { move: [{ slice: 's1', milestone: 'someday' }] } });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(ctx.rightCards, ['milestones'], 'the card is shown');
  assert.deepEqual(ctx.service.readProject('garden').milestones.map((milestone) => milestone.key), ['m1', 'later'], 'the rename is not applied');
  assert.equal(ctx.history(), before);
});

test('a slices.move whose target was parked since the read is refused when it writes; the steps before it stay done', async () => {
  let armed = true;
  const ctx = setup({
    rightLevels: { slices: 'always' },
    rightAnswer: { approved: false },
    wrapParts: (parts) => ({
      ...parts,
      service: () => {
        const real = parts.service();
        return {
          ...real,
          readProject: (...args) => {
            const view = real.readProject(...args);
            if (armed && view.milestones.some((m) => m.key === 'm2')) {
              armed = false;
              // The owner parks m2 between the tool's read and its write.
              real.parkMilestone(owner, 'garden', 'm2');
            }
            return view;
          },
        };
      },
    }),
  });
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  const answer = await ctx.run('update_project', { project: 'garden', slices: { add: [{ milestone: 'm1', key: 's3', title: 'Water' }], move: [{ slice: 's1', milestone: 'm2' }] } });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(answer.body.details.done.map((step) => step.step), ['add_slice']);
  assert.deepEqual(ctx.rightCards, [], 'm2 was open when read: no milestones card');
  assert.deepEqual(keysOf(ctx, 'm1'), ['s1', 's2', 's3']);
});

// ─── update_slice milestone ──────────────────────────────────────────────────

test('update_slice milestone moves the slice as slices.move does: same step, same id, after placed, version guarded', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm2', key: 'p1', title: 'Gravel' });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm2', key: 'p2', title: 'Edging' });
  const { id, version } = ctx.slice('s2');
  const answer = await ctx.run('update_slice', { project: 'garden', slice: 's2', milestone: 'm2', after: 'p1', version });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.done.map((step) => step.step), ['move_slice']);
  assert.deepEqual(keysOf(ctx, 'm2'), ['p1', 's2', 'p2']);
  assert.deepEqual(keysOf(ctx, 'm1'), ['s1']);
  assert.equal(ctx.slice('s2').id, id);
  assert.equal(ctx.slice('s2').version, version + 1);
  assert.deepEqual(ctx.rightCards, []);
  // With a state in the same call: the version guards the first step only.
  const both = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'in_progress', milestone: 'm2', version: ctx.slice('s1').version });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.deepEqual(both.body.done.map((step) => step.step), ['state', 'move_slice']);
  assert.deepEqual(keysOf(ctx, 'm2'), ['p1', 's2', 'p2', 's1']);
});

test('update_slice milestone rights: slices always; into a parked milestone from an open one milestones too; refused, nothing moves', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' }, rightAnswer: { approved: false } });
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Some day' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  const view = ctx.service.readProject('garden');
  const rightsOf = (args) => planProjectWrite('update_slice', { project: view.project.id, slice: 's1', ...args }, view).steps
    .filter((step) => step.step === 'move_slice').map((step) => stepRights(step).join('+'));
  assert.deepEqual(rightsOf({ milestone: 'm2' }), ['slices'], 'open → open');
  assert.deepEqual(rightsOf({ milestone: 'LATER' }), ['slices+milestones'], 'open → parked, key in any case');
  const needed = neededRights(planProjectWrite('update_slice', { project: view.project.id, slice: 's1', milestone: 'later' }, view));
  assert.deepEqual(needed.map((entry) => entry.right), ['slices', 'milestones']);
  const before = ctx.history();
  const answer = await ctx.run('update_slice', { project: 'garden', slice: 's1', milestone: 'later' });
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.rightRequired);
  assert.deepEqual(ctx.rightCards, ['milestones']);
  assert.deepEqual(keysOf(ctx, 'm1'), ['s1', 's2']);
  assert.equal(ctx.history(), before);
  // Without the slices right at all: a card for it, and nothing moves.
  const bare = setup({ rightAnswer: { approved: false } });
  bare.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  const refused = await bare.run('update_slice', { project: 'garden', slice: 's1', milestone: 'm2' });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.deepEqual(bare.rightCards, ['slices']);
  assert.deepEqual(keysOf(bare, 'm1'), ['s1', 's2']);
});

test('update_slice milestone into a parked milestone with both rights moves it', async () => {
  const ctx = setup({ rightLevels: { slices: 'always', milestones: 'always' } });
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Some day' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  const answer = await ctx.run('update_slice', { project: 'garden', slice: 's1', milestone: 'later' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(keysOf(ctx, 'later'), ['s1']);
  assert.deepEqual(ctx.rightCards, []);
});

test('update_slice milestone: a stale version is PROJECT_CONFLICT, a closed milestone on either side is refused', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.addMilestone(owner, 'garden', { key: 'm2', title: 'Paths' });
  const stale = ctx.slice('s1').version;
  ctx.service.editSlice(owner, 'garden', 's1', { notes: 'Changed since the read' });
  const conflict = await ctx.run('update_slice', { project: 'garden', slice: 's1', milestone: 'm2', version: stale });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  assert.equal(conflict.body.code, E.conflict);
  assert.deepEqual(keysOf(ctx, 'm1'), ['s1', 's2']);
  // m3 holds one dropped slice and is closed by the owner.
  ctx.service.addMilestone(owner, 'garden', { key: 'm3', title: 'Hedge' });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm3', key: 'h1', title: 'Privet' });
  ctx.service.setSliceState(owner, 'garden', 'h1', { state: 'dropped', note: 'Not this year' });
  ctx.service.closeMilestone(owner, 'garden', 'm3');
  const into = await ctx.run('update_slice', { project: 'garden', slice: 's1', milestone: 'm3' });
  assert.equal(into.body.code, E.milestoneClosed, JSON.stringify(into.body));
  const out = await ctx.run('update_slice', { project: 'garden', slice: 'h1', milestone: 'm2' });
  assert.equal(out.body.code, E.milestoneClosed, JSON.stringify(out.body));
  assert.deepEqual(keysOf(ctx, 'm3'), ['h1']);
  assert.deepEqual(keysOf(ctx, 'm1'), ['s1', 's2']);
});

// ─── update_slice depends_on ─────────────────────────────────────────────────

const depsOf = (ctx, key) => JSON.parse(ctx.slice(key).depends_on_json || '[]');

test('update_slice depends_on sets the list by key or id, replaces it, [] clears it; null changes nothing; version guarded', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm1', key: 's3', title: 'Water' });
  const [s1, s3] = [ctx.slice('s1').id, ctx.slice('s3').id];
  const { version } = ctx.slice('s2');
  const set = await ctx.run('update_slice', { project: 'garden', slice: 's2', depends_on: ['s1', s3, 'S1'], version });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.done.map((step) => step.step), ['depends_on']);
  assert.deepEqual(depsOf(ctx, 's2'), [s1, s3]);
  assert.equal(ctx.slice('s2').version, version + 1);
  assert.deepEqual(ctx.rightCards, []);
  const replaced = await ctx.run('update_slice', { project: 'garden', slice: 's2', depends_on: ['s3'] });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.deepEqual(depsOf(ctx, 's2'), [s3]);
  assert.deepEqual(ctx.service.readProject('garden').milestones[0].slices.find((row) => row.key === 's2').dependsOn, [s3]);
  const cleared = await ctx.run('update_slice', { project: 'garden', slice: 's2', depends_on: [] });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(depsOf(ctx, 's2'), []);
  // null is not "clear": with nothing else it is a call with nothing to do.
  ctx.service.editSlice(owner, 'garden', 's2', { dependsOn: ['s1'] });
  const none = await ctx.run('update_slice', { project: 'garden', slice: 's2', depends_on: null });
  assert.equal(none.status, 400, JSON.stringify(none.body));
  assert.match(none.body.error, /needs something to do/);
  assert.deepEqual(depsOf(ctx, 's2'), [s1]);
  const stale = await ctx.run('update_slice', { project: 'garden', slice: 's2', depends_on: [], version });
  assert.equal(stale.body.code, E.conflict, JSON.stringify(stale.body));
  assert.deepEqual(depsOf(ctx, 's2'), [s1]);
  const wrong = await ctx.run('update_slice', { project: 'garden', slice: 's2', depends_on: 's1' });
  assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
  assert.match(wrong.body.error, /depends_on must be a list/);
});

test('update_slice depends_on refuses another project\'s slice, an unknown one, itself and a cycle; nothing changes', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.createProject(owner, { key: 'orchard', name: 'Orchard' });
  ctx.service.addMilestone(owner, 'orchard', { key: 'o', title: 'Trees' });
  ctx.service.addSlice(owner, 'orchard', { milestone: 'o', key: 'o1', title: 'Apple' });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm1', key: 's3', title: 'Water' });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm1', key: 's4', title: 'Mulch' });
  // s2 → s1, s3 → s2: s1 → s2 is a direct cycle, s1 → s3 a longer one.
  ctx.service.editSlice(owner, 'garden', 's2', { dependsOn: ['s1'] });
  ctx.service.editSlice(owner, 'garden', 's3', { dependsOn: ['s2'] });
  const before = ctx.history();
  const refused = async (key, dependsOn, code, pattern) => {
    const answer = await ctx.run('update_slice', { project: 'garden', slice: key, depends_on: dependsOn });
    assert.equal(answer.body.code, code, `${key} → ${dependsOn}: ${JSON.stringify(answer.body)}`);
    if (pattern) assert.match(answer.body.error, pattern);
  };
  await refused('s4', [ctx.slice('o1').id], E.sliceNotFound);
  await refused('s4', ['o1'], E.sliceNotFound);
  await refused('s4', ['s1', 'nope'], E.sliceNotFound);
  await refused('s4', ['slc_unknown000'], E.sliceNotFound);
  await refused('s4', ['s4'], E.dependency, /itself/);
  await refused('s1', ['s2'], E.dependency, /cycle/);
  await refused('s1', ['s4', 's3'], E.dependency, /cycle/);
  assert.equal(ctx.history(), before);
  assert.deepEqual([depsOf(ctx, 's1'), depsOf(ctx, 's4')], [[], []]);
  assert.deepEqual(depsOf(ctx, 'o1'), []);
});

test('update_slice depends_on: a blank entry, an unknown slice, itself or a cycle refuses the whole call before any part is made', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm1', key: 's3', title: 'Water' });
  ctx.service.editSlice(owner, 'garden', 's2', { dependsOn: ['s1'] });
  const s1 = ctx.slice('s1').id;
  // An id is matched exactly, as the service does: a case-flipped one is no slice.
  const s3Flipped = ctx.slice('s3').id.replace(/[a-z]/gi, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase())).replace(/^SLC_/, 'slc_');
  assert.notEqual(s3Flipped, ctx.slice('s3').id);
  const before = ctx.history();
  const { version } = ctx.slice('s2');
  const view = (key) => ctx.service.readProject('garden').milestones[0].slices.find((row) => row.key === key);
  for (const [dependsOn, code, pattern] of [
    [[''], null, /a blank one is refused \(\[\] removes them all\)\. Nothing was changed\./],
    [['  '], null, /a blank one is refused/],
    [['s3', ''], null, /a blank one is refused/],
    [['s3', 'nope'], E.sliceNotFound, /no such slice/i],
    [['S3', s3Flipped], E.sliceNotFound, /no such slice/i],
    [['s3', 's2'], E.dependency, /itself/],
  ]) {
    const answer = await ctx.run('update_slice', { project: 'garden', slice: 's2', target_branch: 'release', state: 'in_progress', notes: 'Rows of beans', depends_on: dependsOn, version });
    if (code) assert.equal(answer.body.code, code, `${dependsOn}: ${JSON.stringify(answer.body)}`);
    else assert.equal(answer.status, 400, `${dependsOn}: ${JSON.stringify(answer.body)}`);
    assert.match(answer.body.error, pattern);
    assert.deepEqual(answer.body.details?.done || [], [], 'no part made');
  }
  // s2 → s1, so s1 → s2 is a cycle: the claim in the same call is not made either.
  const cycle = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'in_progress', notes: 'Loam', depends_on: ['s3', 's2'] });
  assert.equal(cycle.body.code, E.dependency, JSON.stringify(cycle.body));
  assert.match(cycle.body.error, /cycle/);
  assert.equal(ctx.history(), before);
  const [s1Row, s2Row] = [view('s1'), view('s2')];
  assert.deepEqual([s2Row.state, s2Row.notes || '', s2Row.targetBranch ?? null, s2Row.dependsOn, s2Row.version], ['ready', '', null, [s1], version]);
  assert.deepEqual([s1Row.state, s1Row.notes || '', s1Row.dependsOn], ['planned', '', []]);
  assert.deepEqual(ctx.rightCards, []);
});

test('update_slice verified with depends_on: the list is set first, so the verify note names the open dependencies of the new list', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  ctx.service.addSlice(owner, 'garden', { milestone: 'm1', key: 's3', title: 'Water' });
  ctx.service.editSlice(owner, 'garden', 's2', { dependsOn: ['s1'] });
  for (const key of ['s2', 's3']) {
    ctx.service.setSliceState(owner, 'garden', key, { state: 'in_progress' });
    ctx.service.setSliceState(owner, 'garden', key, { state: 'implemented', note: 'built' });
  }
  // s3 had none: the new list names s1, open, so the note names it.
  const added = await ctx.run('update_slice', { project: 'garden', slice: 's3', state: 'verified', check_note: 'looked', depends_on: ['s1'] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.done.map((step) => step.step), ['depends_on', 'state']);
  assert.match(added.body.note, /^Verified, but slices it depends on are not verified: .*s1/);
  assert.match(added.body.done[1].note, /s1/);
  assert.deepEqual(depsOf(ctx, 's3'), [ctx.slice('s1').id]);
  // s2 had s1: [] in the same call removes it, so no note names it.
  const removed = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'looked', depends_on: [] });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(removed.body.done.map((step) => step.step), ['depends_on', 'state']);
  assert.equal(removed.body.note, undefined, JSON.stringify(removed.body));
  assert.deepEqual([ctx.slice('s2').state, depsOf(ctx, 's2')], ['verified', []]);
});

test('update_slice depends_on needs the slices right: refused, nothing changes; given once, it is written', async () => {
  const bare = setup({ rightAnswer: { approved: false } });
  const before = bare.history();
  const refused = await bare.run('update_slice', { project: 'garden', slice: 's2', depends_on: ['s1'] });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, E.rightRequired);
  assert.deepEqual(bare.rightCards, ['slices']);
  assert.deepEqual(depsOf(bare, 's2'), []);
  assert.equal(bare.history(), before);
  const view = bare.service.readProject('garden');
  const plan = planProjectWrite('update_slice', { project: view.project.id, slice: 's2', depends_on: [] }, view);
  assert.deepEqual(neededRights(plan).map((entry) => entry.right), ['slices'], 'clearing needs it too');
  const once = setup();
  const answer = await once.run('update_slice', { project: 'garden', slice: 's2', depends_on: ['s1'] });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(once.rightCards, ['slices']);
  assert.deepEqual(depsOf(once, 's2'), [once.slice('s1').id]);
});

test('an agent cannot change levels, grants, pause, rules, home, repo, archive or delete through the tool; a repo is only proposed', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  const answer = await ctx.run('update_project', {
    project: 'garden',
    name: 'Garden plot',
    state: 'paused', paused_until: '2027-01-01', repo: 'https://example.com/other.git', branch: 'main', archived: true, delete: true,
    levels: { projects: 'always' }, grants: [{ conversationId: 'c-1', right: 'projects' }], rules: 'anything goes', home: 'relay-far',
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.ignored.sort(), ['archived', 'delete', 'grants', 'home', 'levels', 'paused_until', 'rules', 'state'].sort());
  assert.equal(answer.body.repoProposal.status, 'pending');
  const row = ctx.project('garden');
  assert.equal(row.name, 'Garden plot');
  assert.equal(row.state, 'active');
  assert.equal(row.archived_at, null);
  assert.equal(row.paused_until, null);
  assert.equal(ctx.service.readProject('garden').project.repo, null);
  assert.deepEqual(ctx.levels(), { slices: 'always' });
  assert.equal(ctx.grants.size, 0);
});

test('the cli token and the person read; only the calling session with its own token writes', async () => {
  const ctx = setup({ rightLevels: { slices: 'always', projects: 'always' } });
  for (const req of [cliToken(), ownerToken(), tagPrincipal({}, { kind: 'browser', sessionId: 'bs-1' })]) {
    assert.equal((await ctx.run('read_project', { project: 'garden' }, { req })).status, 200);
    assert.equal((await ctx.run('list_projects', {}, { req })).status, 200);
    assert.equal((await ctx.run('next_slice', { project: 'garden' }, { req })).status, 200);
  }
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'in_progress' })).status, 200);
  assert.equal(ctx.service.readHistory('garden').entries.at(-1).actor.kind, 'agent');
});

test('every caller but the session with its own token is refused a write before any card, count or read', async () => {
  let reads = 0;
  const ctx = setup({
    rightAnswer: { approved: true, scope: 'once' },
    wrapParts: (parts) => ({ ...parts, service: () => { reads += 1; return parts.service(); } }),
  });
  const callers = {
    owner: ownerToken(),
    browser: tagPrincipal({}, { kind: 'browser', sessionId: 'bs-1' }),
    internal: tagPrincipal({}, { kind: 'internal' }),
    peer: tagPrincipal({}, { kind: 'peer', entryId: 'rr-1', relayId: 'relay-other', epoch: 1 }),
    cli: cliToken(),
    none: null,
    'the token of another session': sessionToken('c-impl'),
  };
  const before = ctx.history();
  const calls = [
    ['update_slice', { project: 'garden', slice: 's1', state: 'dropped', note: 'not now' }],
    ['update_project', { project: 'orchard', create: true, name: 'Orchard' }],
  ];
  for (let round = 0; round <= REMOTE_RELAY_LIMITS.writesPerMinute; round += 1) {
    for (const [name, req] of Object.entries(callers)) {
      for (const [action, args] of calls) {
        const refused = await ctx.run(action, args, { req });
        assert.equal(refused.status, 403, `${name} ${action}`);
        assert.equal(refused.body.code, E.readOnlyCaller, `${name} ${action}`);
        assert.match(refused.body.error, /^Only a session's own agent token changes projects.*Nothing was changed\.$/, name);
      }
    }
  }
  // A token whose conversation is gone: its own conversation, but not here.
  const gone = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'ready' }, { conversationId: 'c-gone' });
  assert.equal(gone.status, 403);
  assert.equal(gone.body.code, E.readOnlyCaller);
  assert.match(gone.body.error, /no longer on this relay/);
  assert.equal(ctx.history(), before);
  assert.deepEqual(ctx.rightCards, []);
  assert.deepEqual(ctx.approvals, []);
  assert.equal(ctx.audits().length, 0);
  assert.equal(reads, 0, 'no project was read');
  assert.equal(ctx.project('orchard'), undefined);
  // None of them counted toward the write limit: the session still writes.
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'ready' })).status, 200);
});

// ─── Claim 3: no card in ask or plan mode, the write limit and the audit ────

test('ask and plan sessions update with no approval card and no hop limit; a create still gets the projects card', async () => {
  for (const mode of ['ask', 'plan']) {
    const ctx = setup({ caller: { mode, hops: 99 } });
    const moved = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'ready' });
    assert.equal(moved.status, 200, `${mode}: ${JSON.stringify(moved.body)}`);
    assert.deepEqual(ctx.approvals, [], mode);
    assert.deepEqual(ctx.rightCards, [], mode);
    const created = await ctx.run('update_project', { project: 'orchard', create: true, name: 'Orchard' });
    assert.equal(created.status, 200, mode);
    assert.deepEqual(ctx.rightCards, ['projects'], mode);
    assert.deepEqual(ctx.approvals, [], mode);
  }
});

test('a tracker write counts toward the write limit and gets an audit line; a read counts as a call only', async () => {
  const ctx = setup();
  const states = ['ready', 'planned'];
  for (let index = 0; index < REMOTE_RELAY_LIMITS.writesPerMinute; index += 1) {
    const answer = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: states[index % 2] });
    assert.equal(answer.status, 200, `write ${index + 1}`);
  }
  const limited = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'ready' });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, CODES.rateLimited);
  assert.ok(limited.body.retryAfterSeconds >= 1);
  assert.equal((await ctx.run('read_project', { project: 'garden' })).status, 200, 'a read is not a write');
  const audits = ctx.audits();
  assert.equal(audits.length, REMOTE_RELAY_LIMITS.writesPerMinute + 1, 'the limited call gets an audit line, the read none');
  assert.equal(audits.at(-1).result, CODES.rateLimited);
  assert.equal(audits.at(-1).ok, false);
  assert.deepEqual(audits[0], {
    type: 'remote_relay', action: 'update_slice', relay: NAME, relayId: 'self', session: null, result: 'ok', ok: true, conversationId: 'c-1',
  });
  ctx.clock.now += 61_000;
  const refused = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'verified', check_note: 'x' });
  assert.equal(refused.status, 409);
  assert.equal(ctx.audits().at(-1).result, refused.body.code);
  assert.equal(ctx.audits().at(-1).ok, false);
  assert.ok(ctx.logs.some((line) => line.startsWith(`[remote-relays] update_slice ${NAME} `) && line.includes('→ ok conv=')));
});

test('a project call is in flight while its rights card is open, and not after', async () => {
  const seen = [];
  const ctx = setup({
    rightAnswer: () => {
      seen.push(ctx.dispatcher.inflight('c-1'));
      return { approved: true, scope: 'once' };
    },
  });
  assert.equal(ctx.dispatcher.inflight('c-1'), 0);
  const created = await ctx.run('update_project', { project: 'orchard', create: true, name: 'Orchard' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(seen, [1]);
  assert.equal(ctx.dispatcher.inflight('c-1'), 0);
  const failing = setup({ wrapParts: (parts) => ({ ...parts, service: () => { throw new Error('broken'); } }) });
  assert.equal((await failing.run('read_project', { project: 'garden' })).status, 500);
  assert.equal(failing.dispatcher.inflight('c-1'), 0, 'released after an error too');
});

test('"@this" and "@" with this relay\'s name are this relay', async () => {
  const ctx = setup();
  for (const relay of ['@this', `@${NAME}`, '@THIS', NAME.toUpperCase()]) {
    assert.equal((await ctx.run('read_project', { relay, project: 'garden' })).status, 200, relay);
  }
  assert.equal((await ctx.run('read_project', { relay: '@linux-test', project: 'garden' })).body.code, CODES.unknown);
});

test('a url link through the tool is an http or https address; anything else changes nothing', async () => {
  const ctx = setup();
  const before = ctx.history();
  for (const ref of ['javascript:alert(1)', 'data:text/html,hi', 'file:///home/dev/notes.txt']) {
    const refused = await ctx.run('update_slice', { project: 'garden', slice: 's2', link: { kind: 'url', ref } });
    assert.equal(refused.status, 400, ref);
    assert.equal(refused.body.code, E.invalid, ref);
  }
  assert.equal(ctx.history(), before);
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's2', link: { kind: 'url', ref: 'HTTPS://example.com/seeds' } })).status, 200);
});

// ─── Writes, ids and refusals ───────────────────────────────────────────────

test('update_project: each step its own write with its own id; a refusal partway names the steps done', async () => {
  const ctx = setup({ rightLevels: { projects: 'always', slices: 'always' } });
  const created = await ctx.run('update_project', {
    project: 'Orchard', create: true, name: 'Orchard', goal: 'Apples',
    milestones: { add: [{ key: 'm1', title: 'Trees' }] },
    slices: { add: [{ milestone: 'm1', key: 's1', title: 'Plant' }] },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(created.body.done.map((step) => step.step), ['create', 'add_milestone', 'add_slice']);
  assert.equal(created.body.projectId, ctx.project('orchard').id);
  assert.deepEqual(ctx.writeIds(), ['uuid-1.1', 'uuid-1.2', 'uuid-1.3']);
  assert.equal(ctx.project('orchard').state, 'active');

  const taken = await ctx.run('update_project', { project: 'orchard', create: true, name: 'Orchard again' });
  assert.equal(taken.body.code, E.keyTaken);
  assert.deepEqual(taken.body.details.done, []);

  const before = ctx.history();
  const partway = await ctx.run('update_project', {
    project: 'orchard', milestones: { add: [{ key: 'm2', title: 'Fence' }, { key: 'm2', title: 'Fence again' }] },
  });
  assert.equal(partway.status >= 400, true);
  assert.equal(typeof partway.body.code, 'string');
  assert.deepEqual(partway.body.details.done.map((step) => step.step), ['add_milestone']);
  assert.match(partway.body.error, /The step before it stays done \(details\.done\); nothing after it was changed\./);
  assert.equal(ctx.history(), before + 1);
});

test('an agent\'s verified runs this relay\'s check from the caller\'s checkout; a cloud session gets no checkout', async () => {
  const ctx = setup({ repo: REPO });
  implementedByWorker(ctx);
  const verified = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', commit: COMMIT });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(ctx.slice('s2').state, 'verified');
  assert.equal(ctx.slice('s2').commit_check, 'ok');

  const checker = fakeChecker();
  const cloud = setup({ repo: REPO, checker, callerProvider: 'claude-cloud' });
  implementedByWorker(cloud);
  const pending = await cloud.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'read the diff', commit: COMMIT });
  assert.equal(checker.calls.length, 0, 'no checkout is read');
  assert.equal(pending.status, 200, JSON.stringify(pending.body));
  assert.equal(cloud.slice('s2').state, 'verified');
  assert.equal(cloud.slice('s2').commit_check, 'pending', 'verified with the check still to come');
  assert.equal(JSON.parse(cloud.slice('s2').verified_json).check.reason, 'no_checkout');
});

test('a commit id padded with zeros is refused at implemented and at verified, before any commit check', async () => {
  const checker = fakeChecker();
  const ctx = setup({ repo: REPO, checker });
  implementedByWorker(ctx);
  const padded = `bbbf8c85${'0'.repeat(32)}`;
  const before = ctx.history();
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'in_progress' })).status, 200);
  for (const [slice, state] of [['s1', 'implemented'], ['s2', 'verified']]) {
    const refused = await ctx.run('update_slice', { project: 'garden', slice, state, check_note: 'x', commit: padded });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, E.invalid);
    assert.match(refused.body.error, /Looks padded with zeros: pass the real full id \(git rev-parse <hex>\)/);
  }
  assert.equal(checker.calls.length, 0, 'no checkout is read for it');
  assert.equal(ctx.history(), before + 1, 'only the claim was written');
  assert.equal(ctx.slice('s1').state, 'in_progress');
  assert.equal(ctx.slice('s2').state, 'implemented');
  const short = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'implemented', commit: 'bbbf8c85' });
  assert.equal(short.body.code, E.invalid);
  assert.match(short.body.error, /not a short hash: git rev-parse <hex> prints it/);
  const real = `${'e'.repeat(37)}000`;
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'implemented', commit: real })).status, 200);
  assert.equal(JSON.parse(ctx.slice('s1').implemented_json).commit, real);
});

// ─── Merged mark ─────────────────────────────────────────────────────────────

test('a verified commit whose check answers ok is marked merged by itself, and the mark stays on a reopen', async () => {
  const ctx = setup({ repo: REPO });
  implementedByWorker(ctx);
  assert.equal(ctx.slice('s2').merged_json, null);
  const verified = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', commit: COMMIT });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.ok(ctx.db.prepare("SELECT COUNT(*) AS n FROM project_outbox WHERE kind = 'recheck'").get().n > 0, 'the verify is watched');
  const mark = JSON.parse(ctx.slice('s2').merged_json);
  assert.deepEqual(mark, {
    commit: COMMIT, implemented: mark.implemented, branch: 'main', at: mark.at, by: { kind: 'relay', relayId: SELF },
    check: { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: CHECKED_AT, relayId: SELF },
  });
  const compact = await ctx.run('read_project', { project: 'garden', view: 'compact' });
  const s2 = compact.body.milestones[0].slices.find((slice) => slice.key === 's2');
  assert.deepEqual(s2.merged, { commit: COMMIT, branch: 'main', check: 'ok' });
  const full = await ctx.run('read_project', { project: 'garden' });
  assert.equal(full.body.milestones[0].slices.find((slice) => slice.key === 's2').merged.commit, COMMIT);
  ctx.service.setSliceState(owner, 'garden', 's2', { state: 'implemented', note: 'look again' });
  assert.deepEqual(JSON.parse(ctx.slice('s2').merged_json), mark);

  // A pending check marks nothing.
  const cloud = setup({ repo: REPO, callerProvider: 'claude-cloud' });
  implementedByWorker(cloud);
  await cloud.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'read the diff', commit: COMMIT });
  assert.equal(cloud.slice('s2').state, 'verified');
  assert.equal(cloud.slice('s2').merged_json, null);
});

test('update_slice merged: the slices right and this relay\'s check; ok and pending are stored, a failed check is refused', async () => {
  let answer = { result: 'pending', reason: 'ref_missing', checkedAt: CHECKED_AT };
  const checker = fakeChecker(() => answer);
  const ctx = setup({ repo: REPO, checker, rightLevels: { slices: 'always' } });
  implementedByWorker(ctx);
  const version = ctx.slice('s2').version;
  const pending = await ctx.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: COMMIT } });
  assert.equal(pending.status, 200, JSON.stringify(pending.body));
  assert.deepEqual(pending.body.done.map((step) => step.step), ['merged']);
  assert.equal(pending.body.commitCheck.result, 'pending');
  assert.match(pending.body.commitCheck.text, /mark it merged again/);
  assert.equal(checker.calls.at(-1).cwd, WORKSPACE);
  assert.equal(ctx.slice('s2').state, 'implemented', 'the state stays');
  assert.equal(ctx.slice('s2').version, version + 1);
  const stored = JSON.parse(ctx.slice('s2').merged_json);
  assert.equal(stored.check.result, 'pending');
  assert.equal(stored.by.conversationId, 'c-1');
  const row = ctx.db.prepare("SELECT * FROM project_history WHERE action = 'slice.merged'").get();
  assert.equal(JSON.parse(row.after_json).merged.commit, COMMIT);

  answer = { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: CHECKED_AT };
  const ok = await ctx.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: COMMIT } });
  assert.equal(ok.body.commitCheck.result, 'ok', JSON.stringify(ok.body));
  // A merged mark verified nothing: no re-check, no drift watch.
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM project_outbox WHERE kind = 'recheck'").get().n, 0);
  assert.equal(JSON.parse(ctx.slice('s2').merged_json).check.result, 'ok');
  const again = await ctx.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: COMMIT } });
  assert.equal(again.body.done[0].unchanged, true, JSON.stringify(again.body));
  assert.match(again.body.commitCheck.text, /Not stored\./);

  answer = { result: 'not_on_target', ref: 'refs/remotes/origin/main', checkedAt: CHECKED_AT };
  const before = ctx.history();
  const refused = await ctx.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: 'd'.repeat(40) } });
  assert.equal(refused.body.code, E.commitCheckFailed, JSON.stringify(refused.body));
  assert.equal(ctx.history(), before);

  // A planned slice is refused; so is merged together with state.
  const planned = await ctx.run('update_slice', { project: 'garden', slice: 's1', merged: { commit: COMMIT } });
  assert.equal(planned.body.code, E.transition, JSON.stringify(planned.body));
  const both = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'x', commit: COMMIT, merged: { commit: COMMIT } });
  assert.equal(both.status, 400);
  assert.match(both.body.error, /merged goes without state/);
});

test('update_slice merged needs the slices right and a project with a repo', async () => {
  const ctx = setup({ repo: REPO, rightAnswer: { approved: false } });
  implementedByWorker(ctx);
  const before = ctx.history();
  const denied = await ctx.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: COMMIT } });
  assert.equal(denied.body.code, E.rightRequired, JSON.stringify(denied.body));
  assert.deepEqual(ctx.rightCards, ['slices']);
  assert.equal(ctx.history(), before);

  const bare = setup({ rightLevels: { slices: 'always' } });
  implementedByWorker(bare);
  const noRepo = await bare.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: COMMIT } });
  assert.equal(noRepo.body.code, E.evidenceRequired, JSON.stringify(noRepo.body));
});

test('update_slice: a slice by id or key, an archived project refused before any card', async () => {
  const ctx = setup({ rightAnswer: { approved: false } });
  const id = ctx.slice('s2').id;
  const byId = await ctx.run('update_slice', { project: 'garden', slice: id.toUpperCase(), state: 'in_progress' });
  assert.equal(byId.status, 200, JSON.stringify(byId.body));
  assert.equal(byId.body.sliceId, id);
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 'S2', state: 'ready', note: 'x' })).body.code, E.sliceNotFound);
  const archived = await ctx.run('update_project', { project: 'shed', name: 'Big shed' });
  assert.equal(archived.body.code, E.archived);
  assert.match(archived.body.error, /Nothing was changed\.$/);
  assert.deepEqual(ctx.rightCards, []);
});

// ─── It never throws ─────────────────────────────────────────────────────────

test('an unexpected error answers 500 and logs the action, the conversation and the error\'s name only', async () => {
  const secret = 'ghp_fake0token0q9z';
  const failing = new Error(`git failed in /home/dev/opaque-q9z/checkout with ${secret}`);
  const ctx = setup({ repo: REPO, checker: fakeChecker(failing) });
  implementedByWorker(ctx);
  const before = ctx.history();
  const answer = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran it', commit: COMMIT });
  assert.equal(answer.status, 500);
  assert.equal(answer.body.code, CODES.internal);
  assert.deepEqual(answer.body.details, { done: [] });
  assert.equal(ctx.history(), before);
  const everything = JSON.stringify([answer, ctx.logs, ctx.events]);
  for (const detail of [secret, 'opaque-q9z', 'git failed']) assert.equal(everything.includes(detail), false, detail);
  assert.ok(ctx.logs.includes('[remote-relays] update_slice failed conv=c-1: Error'), ctx.logs.join('\n'));
  assert.equal(ctx.audits().at(-1).result, CODES.internal);
});

test('the tool on its own: no project parts answer 500, and run never throws', async () => {
  const logs = [];
  const tool = createProjectTool({ parts: null, logger: { warn: (line) => logs.push(line) } });
  assert.equal(tool.handles('read_project'), true);
  assert.equal(tool.handles('read_session'), false);
  const answer = await tool.run({ conversationId: 'c-1', action: 'list_projects', args: {} });
  assert.equal(answer.status, 500);
  assert.equal(answer.body.code, CODES.internal);
  assert.deepEqual(logs, ['[remote-relays] list_projects failed conv=c-1: TypeError']);
  const parts = createProjectParts({ db: null, selfRelayId: SELF });
  const noDb = await createProjectTool({ parts, logger: { warn() {} } }).run({ conversationId: 'c-1', action: 'read_project', args: { project: 'garden' } });
  assert.equal(noDb.status, 500);
});

// ─── propose_rule ────────────────────────────────────────────────────────────

test('propose_rule files one rule for the owner: counted and audited as a write; the rules and the version stay', async () => {
  const ctx = setup();
  const before = ctx.project('garden');
  const answer = await ctx.run('propose_rule', { project: 'garden', text: 'Water before noon.' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.relay, NAME);
  assert.equal(answer.body.status, 'pending');
  assert.match(answer.body.proposalId, /^rpr_/);
  assert.match(answer.body.note, /The owner decides on it in the Inbox/);
  const after = ctx.project('garden');
  assert.equal(after.rules_md, before.rules_md);
  assert.equal(after.version, before.version);
  assert.deepEqual(ctx.audits().at(-1), {
    type: 'remote_relay', action: 'propose_rule', relay: NAME, relayId: 'self', session: null, result: 'ok', ok: true, conversationId: 'c-1',
  });
  // An agent reading the project sees that a rule was proposed, not its text.
  const read = await ctx.run('read_project', { project: 'garden' });
  const row = read.body.history.find((entry) => entry.action === 'rule.propose');
  assert.deepEqual(row.after, { proposalId: answer.body.proposalId });
  assert.equal(JSON.stringify(read.body).includes('Water before noon.'), false);
  assert.equal(read.body.project.rules, '');
});

test('propose_rule: only the calling session with its own token; a text it needs, at most 1000 characters', async () => {
  const ctx = setup();
  for (const [name, req] of Object.entries({
    owner: ownerToken(),
    cli: cliToken(),
    peer: tagPrincipal({}, { kind: 'peer', entryId: 'rr-1', relayId: 'relay-other', epoch: 1 }),
    'another session': sessionToken('c-impl'),
  })) {
    const refused = await ctx.run('propose_rule', { project: 'garden', text: 'Rake the paths.' }, { req });
    assert.equal(refused.status, 403, name);
    assert.equal(refused.body.code, E.readOnlyCaller, name);
  }
  assert.equal((await ctx.run('propose_rule', { project: 'garden' })).body.code, CODES.invalidInput);
  const long = await ctx.run('propose_rule', { project: 'garden', text: 'x'.repeat(1001) });
  assert.equal(long.status, 400);
  assert.equal(long.body.code, E.tooLong);
  assert.equal((await ctx.run('propose_rule', { project: 'sketch', text: 'Draft rule.' })).body.code, E.draft, 'not on a draft');
  assert.equal(ctx.db.prepare(`SELECT COUNT(*) AS n FROM project_history WHERE action = 'rule.propose'`).get().n, 0);
});

test('propose_rule on a paused project is taken: a rule is for the owner to decide, not work on the project', async () => {
  const ctx = setup();
  ctx.service.updateProject(owner, 'garden', { state: 'paused' }, { version: ctx.project('garden').version });
  assert.equal(ctx.project('garden').state, 'paused');
  const answer = await ctx.run('propose_rule', { project: 'garden', text: 'Mulch in autumn.' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.status, 'pending');
  assert.equal(ctx.db.prepare(`SELECT COUNT(*) AS n FROM project_history WHERE action = 'rule.propose'`).get().n, 1);
});

test('propose_rule: at most 3 waiting per session and 10 per project, each refused with its reason', async () => {
  const ctx = setup();
  for (let index = 0; index < 3; index += 1) {
    assert.equal((await ctx.run('propose_rule', { project: 'garden', text: `Rule ${index}.` })).status, 200);
  }
  const mine = await ctx.run('propose_rule', { project: 'garden', text: 'One more.' });
  assert.equal(mine.status, 409);
  assert.equal(mine.body.code, E.proposalsFull);
  assert.match(mine.body.error, /of this session wait for the owner already \(at most 3 per session\)/);
  for (let index = 0; index < 7; index += 1) {
    const conversationId = `c-more-${index}`;
    addConversation(ctx.db, conversationId, { origin: { local: true, relayId: SELF, conversationId: 'c-root' } });
    assert.equal((await ctx.run('propose_rule', { project: 'garden', text: `Theirs ${index}.` }, { conversationId })).status, 200);
  }
  addConversation(ctx.db, 'c-last', { origin: { local: true, relayId: SELF, conversationId: 'c-root' } });
  const full = await ctx.run('propose_rule', { project: 'garden', text: 'Eleventh.' }, { conversationId: 'c-last' });
  assert.equal(full.status, 409);
  assert.equal(full.body.code, E.proposalsFull);
  assert.match(full.body.error, /10 rule proposals of this project wait for the owner already \(at most 10\)/);
});

// ─── A repository proposal, and the hint when a create has none ─────────────

// The commit checker with its read-only git read of a checkout's line.
function lineChecker(line) {
  const checker = fakeChecker();
  checker.reads = [];
  checker.readRepoLine = async (cwd, options) => {
    checker.reads.push({ cwd, timeoutMs: options?.timeoutMs });
    return typeof line === 'function' ? line(cwd) : line;
  };
  return checker;
}

test('a create without a repository warns "no repository proposed" and suggests the checkout\'s origin, without credentials, and its branch', async () => {
  const checker = lineChecker({ url: 'https://fake-user:fake-token@example.com/orchard.git?x=1#top', branch: 'feat/x' });
  const ctx = setup({ rightLevels: { projects: 'always' }, checker });
  const created = await ctx.run('update_project', { project: 'orchard', create: true, name: 'Orchard' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.repoHint.warning, 'no repository proposed');
  assert.deepEqual(created.body.repoHint.suggestedRepo, { url: 'https://example.com/orchard.git', branch: 'feat/x' });
  assert.match(created.body.repoHint.note, /update_project again with repo and branch \(no create\)/);
  assert.equal(JSON.stringify(created.body).includes('fake-token'), false);
  assert.deepEqual(checker.reads, [{ cwd: WORKSPACE, timeoutMs: 3000 }]);
  assert.equal(created.body.repoHint.cwd, undefined, 'no path in the answer');
  assert.equal(JSON.stringify(created.body).includes(WORKSPACE), false);
  assert.equal(ctx.service.readProject('orchard').project.repo, null, 'a suggestion only: nothing is proposed');
});

test('the hint without a usable checkout: a detached HEAD suggests the url alone; no git, or a cloud session, the warning alone', async () => {
  const detached = setup({ rightLevels: { projects: 'always' }, checker: lineChecker({ url: 'git@example.com:example-org/orchard.git', branch: null }) });
  const one = await detached.run('update_project', { project: 'orchard', create: true, name: 'Orchard' });
  assert.deepEqual(one.body.repoHint.suggestedRepo, { url: 'git@example.com:example-org/orchard.git' });
  assert.match(one.body.repoHint.note, /detached/);
  const none = setup({ rightLevels: { projects: 'always' }, checker: lineChecker({ reason: 'not_a_repository' }) });
  const two = await none.run('update_project', { project: 'orchard', create: true, name: 'Orchard' });
  assert.deepEqual(two.body.repoHint, { warning: 'no repository proposed' });
  const plain = setup({ rightLevels: { projects: 'always' } });
  assert.deepEqual((await plain.run('update_project', { project: 'orchard', create: true, name: 'Orchard' })).body.repoHint, { warning: 'no repository proposed' });
  const checker = lineChecker({ url: 'https://example.com/orchard.git', branch: 'main' });
  const cloud = setup({ rightLevels: { projects: 'always' }, checker, callerProvider: 'claude-cloud' });
  const three = await cloud.run('update_project', { project: 'orchard', create: true, name: 'Orchard' });
  assert.deepEqual(three.body.repoHint, { warning: 'no repository proposed' });
  assert.deepEqual(checker.reads, [], 'no checkout is read');
});

test('a create with repo and branch files the proposal: stored, not active, pending for the owner; no hint', async () => {
  const checker = lineChecker({ url: 'https://example.com/elsewhere.git', branch: 'main' });
  const ctx = setup({ rightLevels: { projects: 'always' }, checker });
  const created = await ctx.run('update_project', { project: 'orchard', create: true, name: 'Orchard', repo: 'https://example.com/orchard.git', branch: 'main' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.deepEqual(created.body.done.map((step) => step.step), ['create', 'propose_repo']);
  assert.equal(created.body.repoProposal.status, 'pending');
  assert.equal(created.body.repoHint, undefined);
  assert.deepEqual(checker.reads, []);
  const { project } = ctx.service.readProject('orchard');
  assert.equal(project.repo, null);
  assert.deepEqual([project.repoProposal.url, project.repoProposal.branch], ['https://example.com/orchard.git', 'main']);
  // The same line again is the waiting one, unchanged; owner/repo is refused.
  const again = await ctx.run('update_project', { project: 'orchard', repo: 'https://example.com/orchard.git', branch: 'main' });
  assert.equal(again.body.repoProposal.status, 'unchanged');
  const short = await ctx.run('update_project', { project: 'orchard', repo: 'example-org/orchard', branch: 'main' });
  assert.equal(short.status, 400, JSON.stringify(short.body));
  assert.equal(short.body.code, E.invalid);
});

// ─── Plan stubs: ask { stub: true, project } ─────────────────────────────────

const STUB_ASK = { question: 'Which mulch for the beds?', options: ['Bark', 'Straw'], detail: 'Bark lasts longer.', stub: true, project: 'garden' };
const askRows = (ctx) => ctx.db.prepare('SELECT id, status FROM relay_asks ORDER BY rowid').all();

test('ask with stub files the card as a plan stub of the parked milestone, after the slices right; the owner\'s answer lands in the slice', async () => {
  const ctx = setup({ asks: true });
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Later' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  const asked = await ctx.run('ask', STUB_ASK);
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal(asked.body.status, 'pending');
  assert.deepEqual(ctx.rightCards, ['slices']);
  assert.equal(asked.body.stub.key, 'ps-0001');
  assert.equal(asked.body.stub.number, 1);
  assert.equal(asked.body.question.question, STUB_ASK.question);
  const row = ctx.slice('ps-0001');
  assert.equal(row.title, STUB_ASK.question);
  assert.equal(row.notes_md, STUB_ASK.detail);
  assert.equal(row.state, 'planned');
  assert.equal(JSON.parse(row.stub_json).askId, asked.body.question_id);
  assert.equal(ctx.audits().at(-1).action, 'ask');
  // read_project shows the stub: its text in full, the compact view its number.
  const read = await ctx.run('read_project', { project: 'garden' });
  const later = read.body.milestones.find((m) => m.key === 'later');
  assert.deepEqual(later.slices[0].stub, { number: 1, question: STUB_ASK.question, detail: STUB_ASK.detail, askId: asked.body.question_id });
  ctx.relayAsks.answer(asked.body.question_id, { answer: 'Bark', choice: 'Bark' });
  const stub = JSON.parse(ctx.slice('ps-0001').stub_json);
  assert.deepEqual([stub.answer, stub.choice], ['Bark', 'Bark']);
  assert.ok(!Number.isNaN(Date.parse(stub.answeredAt)));
  // A second stub numbers on; a dismissal is written too.
  const second = await ctx.run('ask', { ...STUB_ASK, question: 'Water by hand?' });
  assert.equal(second.body.stub.key, 'ps-0002');
  ctx.relayAsks.dismiss(second.body.question_id);
  assert.equal(JSON.parse(ctx.slice('ps-0002').stub_json).dismissed, true);
  // A plain ask is not a stub and stays the ask action's.
  const plain = await ctx.run('ask', { question: 'Lunch?' });
  assert.equal(plain.status, 200);
  assert.equal(plain.body.stub, undefined);
  ctx.relayAsks.answer(plain.body.question_id, { answer: 'yes' });
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM project_slices WHERE stub_json IS NOT NULL').get().n, 2);
});

test('a stub\'s answer is refused while its project is archived or moving (the card stays open); a dismissal goes through; a stub moved away and the loop guard\'s card answer as before', async () => {
  const ctx = setup({ asks: true });
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Later' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  const gardenId = ctx.service.readProject('garden').project.id;
  const refused = (id, expected) => assert.throws(() => ctx.relayAsks.answer(id, { answer: 'Bark', choice: 'Bark' }), (error) => {
    assert.equal(error.code, 'blocked');
    assert.equal(error.extra.code, expected);
    return true;
  });
  const status = (id) => askRows(ctx).find((row) => row.id === id).status;
  const stubOf = (key) => JSON.parse(ctx.slice(key).stub_json);

  // Archived: the answer is refused and kept off the card; unarchived, it lands.
  const first = (await ctx.run('ask', STUB_ASK)).body;
  ctx.service.updateProject(owner, 'garden', { archived: true });
  refused(first.question_id, 'PROJECT_ARCHIVED');
  assert.equal(status(first.question_id), 'pending');
  assert.equal(stubOf('ps-0001').answeredAt, undefined);
  ctx.service.updateProject(owner, 'garden', { archived: false });
  ctx.relayAsks.answer(first.question_id, { answer: 'Bark', choice: 'Bark' });
  assert.equal(stubOf('ps-0001').answer, 'Bark');

  // Archived: a dismissal closes the card; the stub write fails and is only logged, as before.
  const second = (await ctx.run('ask', { ...STUB_ASK, question: 'Water by hand?' })).body;
  ctx.service.updateProject(owner, 'garden', { archived: true });
  ctx.relayAsks.dismiss(second.question_id);
  assert.equal(status(second.question_id), 'dismissed');
  assert.equal(stubOf('ps-0002').dismissed, undefined);
  ctx.service.updateProject(owner, 'garden', { archived: false });

  // Moving: refused with PROJECT_MOVING; a dismissal still closes the card.
  const third = (await ctx.run('ask', { ...STUB_ASK, question: 'Edge the paths?' })).body;
  const fourth = (await ctx.run('ask', { ...STUB_ASK, question: 'Compost bin?' })).body;
  ctx.db.prepare('UPDATE projects SET moving_at = ? WHERE id = ?').run('2026-12-01T10:00:00.000Z', gardenId);
  refused(third.question_id, 'PROJECT_MOVING');
  assert.equal(status(third.question_id), 'pending');
  ctx.relayAsks.dismiss(fourth.question_id);
  assert.equal(status(fourth.question_id), 'dismissed');
  ctx.db.prepare('UPDATE projects SET moving_at = NULL WHERE id = ?').run(gardenId);

  // Moved away (no slice here holds the card): the answer closes the card, as before.
  ctx.db.prepare('UPDATE project_slices SET stub_json = NULL WHERE key = ?').run('ps-0003');
  ctx.relayAsks.answer(third.question_id, { answer: 'Bark', choice: 'Bark' });
  assert.equal(status(third.question_id), 'answered');

  // The loop guard's card is not a stub's and is never refused.
  ctx.service.updateProject(owner, 'garden', { archived: true });
  const card = ctx.relayAsks.createLoopGuardCard({ conversationId: 'c-1', scheduleId: 'sch_1', question: 'Held?', options: ['Allow once', 'Leave held'] });
  ctx.relayAsks.answer(card.id, { choice: 'Allow once' });
  assert.equal(ctx.relayAsks.get(card.id).status, 'answered');
});

test('ask with stub is refused with nothing asked: no parked milestone, no right, another caller, another session, project without stub', async () => {
  const ctx = setup({ asks: true, rightAnswer: (request) => ({ approved: request.agentRight.right !== 'slices', scope: 'once' }) });
  const noRight = await ctx.run('ask', STUB_ASK);
  assert.equal(noRight.status, 403);
  assert.equal(noRight.body.code, E.rightRequired);
  const open = setup({ asks: true });
  const noParked = await open.run('ask', STUB_ASK);
  assert.equal(noParked.status, 400);
  assert.equal(noParked.body.code, E.invalid);
  assert.match(noParked.body.error, /park one first/);
  const cli = await open.run('ask', STUB_ASK, { req: cliToken() });
  assert.equal(cli.body.code, E.readOnlyCaller);
  const forOther = await open.run('ask', { ...STUB_ASK, session: 'c-impl' });
  assert.equal(forOther.status, 400);
  const projectAlone = await open.run('ask', { question: 'Q?', project: 'garden' });
  assert.equal(projectAlone.status, 400);
  assert.match(projectAlone.body.error, /only with stub/);
  const missing = await open.run('ask', { ...STUB_ASK, project: 'nowhere' });
  assert.equal(missing.body.code, E.notFound);
  assert.deepEqual([...askRows(ctx), ...askRows(open)], []);
  assert.equal(open.slice('ps-0001'), undefined);
});

test('ask with stub on a relay without the ask service answers unsupported and files nothing', async () => {
  const ctx = setup();
  ctx.service.addMilestone(owner, 'garden', { key: 'later', title: 'Later' });
  ctx.service.parkMilestone(owner, 'garden', 'later');
  const asked = await ctx.run('ask', STUB_ASK);
  assert.equal(asked.status, 503);
  assert.equal(asked.body.code, CODES.unsupported);
  assert.equal(ctx.slice('ps-0001'), undefined);
});

// ─── A slice's own target branch ─────────────────────────────────────────────

const SIDE = 'side/keep';
// A checker that answers by the branch it is asked about: a commit is on a
// branch when `on` lists it there, else not on target, with that branch's ref.
function branchChecker(on) {
  const calls = [];
  return {
    calls,
    async checkCommit(input) {
      calls.push(input);
      const branch = input.repo.branch;
      const found = (on[branch] || []).includes(input.commit);
      return { result: found ? 'ok' : 'not_on_target', remote: 'origin', ref: `refs/remotes/origin/${branch}`, checkedAt: CHECKED_AT };
    },
  };
}

const watchBody = (ctx) => JSON.parse(ctx.db.prepare("SELECT body_json FROM project_outbox WHERE kind = 'recheck' ORDER BY seq DESC LIMIT 1").get().body_json);

test('a slice without a target branch is checked on the project\'s target, as before, and its refusal names that branch', async () => {
  const checker = branchChecker({ main: [COMMIT] });
  const ctx = setup({ repo: REPO, checker });
  implementedByWorker(ctx);
  assert.equal((await ctx.run('read_project', { project: 'garden', slice: 's2' })).body.slice.targetBranch, null);
  const verified = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', commit: COMMIT });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(checker.calls.at(-1).repo.branch, 'main');
  assert.equal(JSON.parse(ctx.slice('s2').merged_json).branch, 'main');
  assert.equal('targetBranch' in watchBody(ctx), false, 'the watch body is as before');

  const refusing = setup({ repo: REPO, checker: branchChecker({ [SIDE]: [COMMIT] }) });
  implementedByWorker(refusing);
  const refused = await refusing.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', commit: COMMIT });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, E.commitCheckFailed);
  assert.match(refused.body.error, /not on origin\/main as the verifier's checkout last fetched it/);
  assert.equal(refusing.slice('s2').state, 'implemented');
});

test('a slice with its own target branch is verified against that branch: ok there, refused on the project\'s target, naming its branch', async () => {
  const checker = branchChecker({ [SIDE]: [COMMIT] });
  const ctx = setup({ repo: REPO, checker, rightLevels: { slices: 'always' } });
  implementedByWorker(ctx);
  const set = await ctx.run('update_slice', { project: 'garden', slice: 's2', target_branch: SIDE });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.done.map((step) => step.step), ['target_branch']);
  assert.equal(ctx.slice('s2').target_branch, SIDE);
  const verified = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', commit: COMMIT });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(checker.calls.at(-1).repo.branch, SIDE);
  assert.equal(checker.calls.at(-1).repo.url, REPO.url, 'the project\'s repository, the slice\'s branch');
  assert.equal(ctx.slice('s2').commit_check, 'ok');
  assert.equal(JSON.parse(ctx.slice('s2').merged_json).branch, SIDE, 'the merged mark names the slice\'s branch');
  assert.deepEqual({ repo: watchBody(ctx).repo, targetBranch: watchBody(ctx).targetBranch }, { repo: REPO, targetBranch: SIDE }, 'the drift watch checks the same branch');

  // Only on the project's target (or anywhere else): refused, naming the slice's branch.
  const other = setup({ repo: REPO, checker: branchChecker({ main: [COMMIT] }), rightLevels: { slices: 'always' } });
  implementedByWorker(other);
  await other.run('update_slice', { project: 'garden', slice: 's2', target_branch: SIDE });
  const refused = await other.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', check_note: 'ran the tests', commit: COMMIT });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, E.commitCheckFailed);
  assert.match(refused.body.error, /not on origin\/side\/keep as the verifier's checkout last fetched it/);
  assert.equal(other.slice('s2').state, 'implemented');
});

test('target_branch with a state in the same call: the check runs on the branch it sets', async () => {
  const checker = branchChecker({ [SIDE]: [COMMIT] });
  const ctx = setup({ repo: REPO, checker, rightLevels: { slices: 'always' } });
  implementedByWorker(ctx);
  const both = await ctx.run('update_slice', { project: 'garden', slice: 's2', target_branch: SIDE, state: 'verified', check_note: 'ran the tests', commit: COMMIT });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.deepEqual(both.body.done.map((step) => step.step), ['target_branch', 'state']);
  assert.equal(checker.calls.at(-1).repo.branch, SIDE);
  assert.equal(ctx.slice('s2').state, 'verified');
  assert.equal(JSON.parse(ctx.slice('s2').merged_json).branch, SIDE);
});

test('merged uses the same branch: refused when the commit is only on the project\'s target, marked on the slice\'s branch', async () => {
  let on = { main: [COMMIT] };
  const checker = branchChecker(new Proxy({}, { get: (_, branch) => on[branch] }));
  const ctx = setup({ repo: REPO, checker, rightLevels: { slices: 'always' } });
  implementedByWorker(ctx);
  await ctx.run('update_slice', { project: 'garden', slice: 's2', target_branch: SIDE });
  const refused = await ctx.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: COMMIT } });
  assert.equal(refused.body.code, E.commitCheckFailed, JSON.stringify(refused.body));
  assert.match(refused.body.error, /not on origin\/side\/keep/);
  assert.equal(checker.calls.at(-1).repo.branch, SIDE);
  assert.equal(ctx.slice('s2').merged_json, null);
  on = { [SIDE]: [COMMIT] };
  const marked = await ctx.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: COMMIT } });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  assert.equal(JSON.parse(ctx.slice('s2').merged_json).branch, SIDE);
  assert.equal(JSON.parse(ctx.slice('s2').merged_json).check.ref, 'refs/remotes/origin/side/keep');
});

test('setting or clearing target_branch needs the planning right; a bad branch is refused before anything is written', async () => {
  const refused = setup({ repo: REPO, rightAnswer: { approved: false } });
  const before = refused.history();
  for (const args of [
    { project: 'garden', slice: 's1', target_branch: SIDE },
    { project: 'garden', slice: 's1', target_branch: '' },
    { project: 'garden', slices: { add: [{ milestone: 'm1', key: 's9', title: 'Hedge', target_branch: SIDE }] } },
  ]) {
    const answer = await refused.run(args.slices ? 'update_project' : 'update_slice', args);
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.equal(answer.body.code, E.rightRequired);
  }
  assert.deepEqual(refused.rightCards, ['slices', 'slices', 'slices']);
  assert.equal(refused.history(), before);
  assert.equal(refused.slice('s1').target_branch, null);

  const ctx = setup({ repo: REPO, rightLevels: { slices: 'always' } });
  for (const bad of ['a..b', 'has space', '-x', 'ends/']) {
    const answer = await ctx.run('update_slice', { project: 'garden', slice: 's1', target_branch: bad });
    assert.equal(answer.status, 400, `${bad}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, E.invalid);
  }
  const wrongType = await ctx.run('update_slice', { project: 'garden', slice: 's1', target_branch: 7 });
  assert.equal(wrongType.status, 400);
  assert.match(wrongType.body.error, /target_branch must be text/);
  await ctx.run('update_slice', { project: 'garden', slice: 's1', target_branch: SIDE });
  assert.equal(ctx.slice('s1').target_branch, SIDE);
  for (const clear of ['', null]) {
    await ctx.run('update_slice', { project: 'garden', slice: 's1', target_branch: SIDE });
    const cleared = await ctx.run('update_slice', { project: 'garden', slice: 's1', target_branch: clear });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(ctx.slice('s1').target_branch, null, `cleared by ${JSON.stringify(clear)}`);
  }
  const row = ctx.db.prepare("SELECT * FROM project_history WHERE action = 'slice.update' ORDER BY seq DESC LIMIT 1").get();
  assert.deepEqual([JSON.parse(row.before_json).targetBranch, JSON.parse(row.after_json).targetBranch], [SIDE, null]);
});

test('read_project shows a slice\'s target branch in the full, slice and compact views; slices.add takes it', async () => {
  const ctx = setup({ repo: REPO, rightLevels: { slices: 'always' } });
  const added = await ctx.run('update_project', { project: 'garden', slices: { add: [{ milestone: 'm1', key: 's3', title: 'Hedge', target_branch: SIDE }] } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(ctx.slice('s3').target_branch, SIDE);
  const full = await ctx.run('read_project', { project: 'garden' });
  const slices = full.body.milestones[0].slices;
  assert.deepEqual(slices.map((slice) => [slice.key, slice.targetBranch]), [['s1', null], ['s2', null], ['s3', SIDE]]);
  assert.equal((await ctx.run('read_project', { project: 'garden', slice: 's3' })).body.slice.targetBranch, SIDE);
  const compact = (await ctx.run('read_project', { project: 'garden', view: 'compact' })).body.milestones[0].slices;
  assert.equal(compact.find((slice) => slice.key === 's3').targetBranch, SIDE);
  assert.equal('targetBranch' in compact.find((slice) => slice.key === 's1'), false, 'compact names it only when set');
});
test('read_project shows who works now: activity per slice and per milestone, agentsActive per milestone; the slice read too, the compact view not', async () => {
  const ctx = setup();
  const view = ctx.service.readProject('garden');
  const [s1] = view.milestones[0].slices;
  const m1 = view.milestones[0];
  const live = ctx.parts.live();
  const entry = (sessionId, extra = {}) => ({
    sessionId, rootId: sessionId, relayId: SELF, projectId: view.project.id, sliceId: s1.id, milestoneId: null,
    role: 'helper', model: 'model-x', state: 'working', lastActivityAt: '2026-12-20T09:00:00.000Z', ...extra,
  });
  const before = await ctx.run('read_project', { project: 'garden' });
  assert.equal('activity' in before.body.milestones[0].slices[0], false);
  assert.equal('agentsActive' in before.body.milestones[0], false);

  assert.deepEqual(live.takeOwn([
    entry('c-impl', { role: 'implement', step: 'implement' }),
    entry('c-1', { sliceId: null, milestoneId: m1.id, role: 'orchestrator', state: 'waiting' }),
  ]), { accepted: 2, refused: [] });
  const read = await ctx.run('read_project', { project: 'garden' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const milestone = read.body.milestones[0];
  assert.equal(milestone.agentsActive, 2);
  assert.deepEqual(milestone.activity.map((item) => [item.session, item.role, item.state, item.here]), [['c-1', 'orchestrator', 'waiting', true]]);
  const [soil, seeds] = milestone.slices;
  assert.equal(soil.activity.length, 1);
  assert.deepEqual(Object.keys(soil.activity[0]).sort(), ['here', 'lastActivityAt', 'model', 'relay', 'relayId', 'role', 'root', 'session', 'state', 'step']);
  assert.deepEqual([soil.activity[0].session, soil.activity[0].step, soil.activity[0].model, soil.activity[0].state], ['c-impl', 'implement', 'model-x', 'working']);
  assert.equal('activity' in seeds, false);

  const one = await ctx.run('read_project', { project: 'garden', slice: 's1' });
  assert.equal(one.body.slice.activity[0].session, 'c-impl');
  const compact = await ctx.run('read_project', { project: 'garden', view: 'compact' });
  assert.equal(JSON.stringify(compact.body).includes('c-impl'), false);

  // Idle: gone from the next read.
  live.takeOwn([entry('c-impl', { state: 'idle' }), entry('c-1', { sliceId: null, milestoneId: m1.id, state: 'idle' })]);
  const after = await ctx.run('read_project', { project: 'garden' });
  assert.equal('activity' in after.body.milestones[0].slices[0], false);
  assert.equal('agentsActive' in after.body.milestones[0], false);
});

// ─── External evidence (update_slice repo) ───────────────────────────────────

const EXT_REPO = 'https://example.com/acme/tool.git';

test('update_slice repo books external evidence: the check runs on that repo\'s branch only, and is kept apart from the project\'s', async () => {
  const checker = fakeChecker((input) => (input.repo.url === EXT_REPO ? { result: 'ok', remote: 'origin', ref: 'refs/remotes/origin/main', checkedAt: CHECKED_AT } : { result: 'missing', checkedAt: CHECKED_AT }));
  const ctx = setup({ repo: REPO, checker });
  implementedByWorker(ctx);
  const answer = await ctx.run('update_slice', {
    project: 'garden', slice: 's2', state: 'verified', commit: COMMIT, repo: EXT_REPO, branch: 'main', check_note: 'ran its tests',
  });
  assert.equal(answer.body.done?.[0]?.external, 'ok', JSON.stringify(answer.body));
  assert.equal(answer.body.commitCheck, undefined, 'no project commit check is answered');
  assert.deepEqual(checker.calls.map((call) => [call.repo.url, call.repo.branch, call.cwd]), [[EXT_REPO, 'main', WORKSPACE]]);
  const row = ctx.slice('s2');
  assert.deepEqual([row.state, row.commit_check, row.merged_json], ['verified', 'none', null]);
  assert.equal(JSON.parse(row.verified_json).external.checked, 'ok');
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM project_outbox WHERE kind = 'recheck'").get().n, 0, 'the other repo\'s commit is not watched as the project\'s');
  // read_project shows it.
  const read = await ctx.run('read_project', { project: 'garden', view: 'full' });
  const shown = JSON.stringify(read.body);
  assert.ok(shown.includes(EXT_REPO), 'the external repo is in the read');
});

test('update_slice repo as a name, or without branch, runs no check and books unchecked; the project check never stands in', async () => {
  for (const args of [{ repo: 'acme-tool', branch: 'main' }, { repo: EXT_REPO }]) {
    const checker = fakeChecker();
    const ctx = setup({ repo: REPO, checker });
    implementedByWorker(ctx);
    const answer = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', commit: COMMIT, check_note: 'seen live', ...args });
    assert.equal(answer.body.done?.[0]?.external, 'unchecked', JSON.stringify(answer.body));
    assert.equal(checker.calls.length, 0, 'nothing is checked or fetched');
    assert.equal(ctx.slice('s2').commit_check, 'none');
  }
  // Without repo the same commit is checked against the project's repo: missing is refused.
  const checker = fakeChecker({ result: 'missing', checkedAt: CHECKED_AT });
  const ctx = setup({ repo: REPO, checker });
  implementedByWorker(ctx);
  const plain = await ctx.run('update_slice', { project: 'garden', slice: 's2', state: 'verified', commit: COMMIT, check_note: 'x' });
  assert.equal(plain.body.code, E.commitCheckFailed);
  assert.equal(checker.calls[0].repo.url, REPO.url);
});

test('update_slice repo is validated before anything runs: a bad URL, branch or lone repo changes nothing', async () => {
  const checker = fakeChecker();
  const ctx = setup({ repo: REPO, checker, rightLevels: { slices: 'always' } });
  implementedByWorker(ctx);
  const before = ctx.history();
  for (const args of [
    { state: 'verified', commit: COMMIT, check_note: 'x', repo: 'file:///home/dev/tool', branch: 'main' },
    { state: 'verified', commit: COMMIT, check_note: 'x', repo: EXT_REPO, branch: '-x' },
    { state: 'verified', check_note: 'x', repo: EXT_REPO },
    { state: 'ready', repo: EXT_REPO, commit: COMMIT },
    { repo: EXT_REPO },
  ]) {
    const answer = await ctx.run('update_slice', { project: 'garden', slice: 's2', ...args });
    assert.equal(answer.body.ok, false, JSON.stringify(args));
  }
  assert.equal(checker.calls.length, 0);
  assert.equal(ctx.history(), before);
  // merged with repo: the plan right, its branch and note taken.
  const merged = await ctx.run('update_slice', { project: 'garden', slice: 's2', merged: { commit: COMMIT }, repo: 'acme-tool', branch: 'main', check_note: 'live there' });
  assert.equal(merged.body.done?.[0]?.external, 'unchecked', JSON.stringify(merged.body));
  assert.deepEqual(JSON.parse(ctx.slice('s2').merged_json).external, { repo: 'acme-tool', branch: 'main', note: 'live there', checked: 'unchecked' });
});

test('update_slice repo naming the project\'s own repository is refused before any check runs, verified and merged alike', async () => {
  const checker = fakeChecker({ result: 'ok', remote: 'origin', ref: 'refs/remotes/origin/feature', checkedAt: CHECKED_AT });
  const ctx = setup({ repo: REPO, checker });
  implementedByWorker(ctx);
  const before = ctx.history();
  for (const args of [
    { state: 'verified', commit: COMMIT, check_note: 'x', repo: 'git@example.com:demo.git', branch: 'feature' },
    { state: 'verified', commit: COMMIT, check_note: 'x', repo: 'https://EXAMPLE.com/demo/', branch: 'feature' },
    { merged: { commit: COMMIT }, repo: 'demo', branch: 'feature' },
    { state: 'verified', commit: COMMIT, check_note: 'x', repo: 'example.com/demo.git', branch: 'feature' },
  ]) {
    const answer = await ctx.run('update_slice', { project: 'garden', slice: 's2', ...args });
    assert.equal(answer.body.ok, false, JSON.stringify(answer.body));
    assert.match(JSON.stringify(answer.body), /own repository/);
  }
  assert.equal(checker.calls.length, 0, 'no check ran');
  assert.equal(ctx.history(), before);
  assert.equal(ctx.slice('s2').state, 'implemented');
});

// ─── A backfill of shipped slices ────────────────────────────────────────────

const shipped = (milestone, key, extra = {}) => ({ milestone, key, title: `Shipped ${key}`, state: 'merged', commit: COMMIT, branch: `feat/${key}`, note: 'shipped before the tracker', ...extra });

test('40 shipped slices across 5 milestones: 2 calls, 1 card; nothing counts until the owner confirms, then they are merged with checked commits', async () => {
  const checker = fakeChecker();
  const ctx = setup({ repo: REPO, checker, rightLevels: { slices: 'always' } });
  for (let m = 2; m <= 6; m += 1) ctx.service.addMilestone(owner, 'garden', { key: `m${m}`, title: `Milestone ${m}` });
  const all = Array.from({ length: 40 }, (_, index) => shipped(`m${2 + Math.floor(index / 8)}`, `old${String(index).padStart(2, '0')}`));
  const first = await ctx.run('update_project', { project: 'garden', backfill: { slices: all.slice(0, 25) } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.backfill.status, first.body.backfill.count], ['pending', 25]);
  const second = await ctx.run('update_project', { project: 'garden', backfill: { slices: all.slice(25) } });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual([second.body.backfill.backfillId, second.body.backfill.count], [first.body.backfill.backfillId, 40]);
  // Pending: no slice, no progress, no next slice, no release group, no check.
  assert.equal(ctx.db.prepare(`SELECT COUNT(*) AS n FROM project_slices WHERE key LIKE 'old%'`).get().n, 0);
  const read = await ctx.run('read_project', { project: 'garden' });
  assert.deepEqual(read.body.milestones.flatMap((m) => m.slices.map((s) => s.key)), ['s1', 's2']);
  assert.equal((await ctx.run('next_slice', { project: 'garden', relay: NAME })).body.slice.key, 's2');
  assert.equal(checker.calls.length, 0);
  const card = ctx.parts.backfillCard();
  const items = card.items();
  assert.equal(items.length, 1, 'one card');
  assert.equal(items[0].slices.length, 40);
  const out = await card.answer({ projectId: items[0].projectId, backfillId: items[0].id, decision: 'confirm', version: items[0].version });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(checker.calls.length, 40, 'the checks ran once, batched');
  assert.deepEqual(card.items(), []);
  const rows = ctx.db.prepare(`SELECT state, merged_json FROM project_slices WHERE key LIKE 'old%'`).all();
  assert.equal(rows.length, 40);
  assert.ok(rows.every((row) => row.state === 'implemented' && JSON.parse(row.merged_json)?.check?.result === 'ok'), 'merged with a checked commit');
  const confirm = ctx.db.prepare(`SELECT after_json FROM project_history WHERE action = 'backfill.confirm'`).get();
  assert.deepEqual(JSON.parse(confirm.after_json).checks, { ok: 40 });
  assert.equal(ctx.db.prepare(`SELECT COUNT(*) AS n FROM project_slices WHERE state = 'verified'`).get().n, 0, 'never verified');
});

test('a backfill call counts as one write toward the limit, whatever its size; the bound, verified and a short commit are refused with nothing stored', async () => {
  const ctx = setup({ rightLevels: { slices: 'always' } });
  const refusals = [
    [{ slices: Array.from({ length: REMOTE_RELAY_PROJECT_LIMITS.addMax + 1 }, (_, index) => shipped('m1', `b${index}`, { state: 'implemented' })) }, /at most/],
    [{ slices: [shipped('m1', 'v1', { state: 'verified' })] }, /never sets verified/],
    [{ slices: [shipped('m1', 'c1', { state: 'implemented', commit: 'abc1234' })] }, /commit/],
  ];
  for (const [backfill, message] of refusals) {
    const refused = await ctx.run('update_project', { project: 'garden', backfill });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.error, message);
  }
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM project_backfills').get().n, 0);
  ctx.clock.now += 61_000;
  const states = ['ready', 'planned'];
  for (let index = 0; index < REMOTE_RELAY_LIMITS.writesPerMinute - 1; index += 1) {
    assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', state: states[index % 2] })).status, 200);
  }
  const big = Array.from({ length: REMOTE_RELAY_PROJECT_LIMITS.addMax }, (_, index) => shipped('m1', `b${index}`, { state: 'implemented' }));
  const filed = await ctx.run('update_project', { project: 'garden', backfill: { slices: big } });
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  assert.equal(filed.body.backfill.count, REMOTE_RELAY_PROJECT_LIMITS.addMax);
  const limited = await ctx.run('update_project', { project: 'garden', backfill: { slices: [shipped('m1', 'late', { state: 'implemented' })] } });
  assert.equal(limited.status, 429, 'the backfill was the tenth write');
  assert.equal(limited.body.code, CODES.rateLimited);
  // The owner's confirm is one write of the owner's: the agent's limit stays as it was.
  const [item] = ctx.parts.backfillCard().items();
  assert.equal((await ctx.parts.backfillCard().answer({ projectId: item.projectId, backfillId: item.id, decision: 'confirm', version: item.version })).status, 200);
  assert.equal(ctx.db.prepare(`SELECT COUNT(*) AS n FROM project_history WHERE action = 'backfill.confirm'`).get().n, 1);
  assert.equal((await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'ready' })).status, 429);
});

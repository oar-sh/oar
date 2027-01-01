import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { createRelayAskService } from '../services/relay-ask-service.mjs';
import { createTokenUsageService } from '../services/token-usage-service.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { pageHistoryRow } from '../services/project-page.mjs';
import { HISTORY_PAGE, PROJECT_ERRORS as E, ProjectError } from '../services/project-service.mjs';
import { createProjectParts, createProjectTool } from '../services/project-tool.mjs';
import { agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// A project's page: GET /api/projects/:projectId, its older changes and the
// owner's "Check again".

const SELF = 'instance-bench';
const AT = '2026-12-01T08:00:00.000Z';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const MARKER = 'MARKER-ask-text-51c2';
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };

function boot({ client = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut', goal: 'A quiet garden' });
  service.addMilestone(owner, 'walnut', { key: 'm1', title: 'Beds' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's1', title: 'Soil' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's2', title: 'Seeds' });
  service.updateProject(owner, 'walnut', { state: 'active' });
  service.createProject(owner, { key: 'sketch', name: 'Sketch', state: 'draft' });
  service.addMilestone(owner, 'sketch', { key: 'm1', title: 'Lines' });
  service.addSlice(owner, 'sketch', { milestone: 'm1', key: 's1', title: 'Pencil' });
  const walnut = service.readProject('walnut', { historyLimit: 0 });
  const ids = { walnut: walnut.project.id, s1: walnut.milestones[0].slices[0].id, sketchS1: service.readProject('sketch', { historyLimit: 0 }).milestones[0].slices[0].id };
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  const calls = [];
  registerProjectRoutes(app, {
    auth: (_req, _res, next) => next(),
    db,
    parts,
    conversationGroups: null,
    remoteRelayRegistry: { selfName: () => 'bench-relay', list: () => [PAIRED] },
    remoteRelayClient: {
      async request(relay, method, path, options = {}) {
        calls.push({ relay: relay.id, method, path, body: options.body });
        if (!client) throw new Error('no paired relay in this test');
        return client(relay, method, path, options);
      },
    },
    remoteRelayInbound: { listRelays: () => [PAIRED], selfNames: () => ['bench-relay'], inboundEnabled: () => true },
    logger: quiet,
  });
  async function call(method, path, { body = {}, params = {}, query = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers: {}, params, query }, principal), res);
    return captured;
  }
  const session = (id, title, ref) => {
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(id, title, AT, AT);
    if (ref) db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), id);
  };
  return { db, parts, service, ids, call, calls, session };
}

const PAGE = '/api/projects/:projectId';
const HISTORY = '/api/projects/:projectId/history';
const CHECK = '/api/projects/:projectId/slices/:sliceId/check-again';

test('the page: the project, its milestones and slices, this relay\'s sessions and cards, its history; for the person only', async () => {
  const fx = boot();
  fx.session('c-soil', 'Digging the soil', { homeRelayId: SELF, projectId: fx.ids.walnut, sliceId: fx.ids.s1, setAt: AT });
  const ask = createRelayAskService({ db: fx.db, logger: quiet }).create({ conversationId: 'c-soil', createdBy: 'c-soil', question: 'Which spade?' }).id;
  fx.service.setSliceState({ kind: 'agent', relayId: SELF, conversationId: 'c-soil' }, 'walnut', 's1', { state: 'in_progress' });
  const { status, body } = await fx.call('GET', PAGE, { params: { projectId: 'walnut' } });
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.project.key, 'walnut');
  assert.equal(body.readOnly, false);
  assert.equal(body.currentMilestoneId, body.milestones[0].id);
  const soil = body.milestones[0].slices[0];
  assert.deepEqual({ ...soil.claimed, at: typeof soil.claimed.at }, { relayId: SELF, conversationId: 'c-soil', at: 'string', local: true, title: 'Digging the soil', relayName: '' });
  const [self, lab] = body.activity;
  assert.equal(self.self, true);
  assert.deepEqual(self.sessions.map((row) => [row.id, row.title, row.sliceKey]), [['c-soil', 'Digging the soil', 's1']]);
  // This relay's own cards keep their line.
  assert.deepEqual(self.cards.map((row) => [row.id, row.kind, row.title, row.sliceKey]), [[ask, 'ask', 'Which spade?', 's1']]);
  assert.equal(lab.id, PAIRED.id);
  assert.equal(lab.seenAt, null);
  assert.ok(body.history.entries.length > 0);
  assert.equal(body.history.entries.at(-1).who, 'home_agent');
  assert.equal(fx.calls.length, 0, 'no ?paired=1: no paired relay asked');
  for (const principal of [agentPrincipal('c-soil'), peerPrincipal(PAIRED)]) {
    for (const [method, path, params] of [['GET', PAGE, { projectId: 'walnut' }], ['GET', HISTORY, { projectId: 'walnut' }], ['POST', CHECK, { projectId: 'walnut', sliceId: 's1' }]]) {
      const refused = await fx.call(method, path, { params, query: { before: '5' }, principal });
      assert.equal(refused.status, 403, `${method} ${path}`);
      assert.equal(refused.body.code, CODES.forbidden);
    }
  }
});

test('?paired=1 asks the paired relays; a paired session\'s title arrives cleaned; a history row carries no note', async () => {
  const fx = boot({
    client: async () => ({ ok: true, projectId: 'x', sessions: [{ id: 'c-far', title: '‮far <b>away</b>', sliceId: 'nope', working: false, lastActivityAt: AT }], cards: [{ kind: 'ask', id: 'a-far', status: 'pending', question: MARKER }] }),
  });
  fx.service.editSlice(owner, 'walnut', 's1', { notes: `${MARKER} a private note` });
  const { body } = await fx.call('GET', PAGE, { params: { projectId: fx.ids.walnut }, query: { paired: '1' } });
  assert.deepEqual(fx.calls.map((row) => [row.relay, row.path, row.body.args.homeRelayId]), [[PAIRED.id, REMOTE_RELAY_PROJECT_PEER_PATHS.project_activity, SELF]]);
  const lab = body.activity[1];
  assert.equal(lab.sessions[0].title, 'far baway/b');
  assert.equal(lab.sessions[0].sliceKey, '');
  assert.ok(!JSON.stringify(body.history).includes(MARKER), 'a history row names the field, not the note');
  assert.ok(body.history.entries.some((row) => row.after?.notes === true));
  assert.ok(!JSON.stringify(body.activity).includes(MARKER), 'no card text of a paired relay');
});

test('the page counts the usage of the project\'s turns: in all, per slice, and each relay\'s share; a paired relay\'s rows join the sums', async () => {
  const fx = boot({
    client: async () => ({
      ok: true, projectId: 'x', sessions: [], cards: [],
      usage: {
        since: '2026-11-30',
        rows: [{ sliceId: fx.ids.s1, week: '2026-11-30', provider: 'cursor', billing: '', inputTokens: 50 }],
        sliceTurns: [{ slices: [fx.ids.s1], turns: 2 }],
        weekTurns: [{ week: '2026-11-30', turns: 2 }],
      },
    }),
  });
  fx.session('c-soil', 'Digging the soil', { homeRelayId: SELF, projectId: fx.ids.walnut, sliceId: fx.ids.s1, setAt: AT });
  const tokens = createTokenUsageService({ db: fx.db, logger: quiet });
  const parsed = normalizeTurnTokenUsageReport({ conversationId: 'c-soil', turnId: 'turn-1', runId: 'run-1', models: [{ model: 'composer-2', inputTokens: 100, outputTokens: 7 }] });
  tokens.recordTurn({ conversationId: 'c-soil', provider: 'cursor', billing: '', report: parsed.report });
  const alone = (await fx.call('GET', PAGE, { params: { projectId: 'walnut' }, query: { usage: '1' } })).body;
  assert.deepEqual([alone.usage.totals.turns, alone.usage.totals.inputTokens, alone.usage.totals.outputTokens], [1, 100, 7]);
  assert.deepEqual(alone.usage.slices.map((row) => [row.key, row.turns]), [['s1', 1]]);
  assert.equal(alone.usage.noSlice, null);
  assert.deepEqual([alone.activity[0].usage.turns, alone.activity[0].usage.inputTokens], [1, 100]);
  assert.equal(alone.activity[1].usage, null, 'a relay never asked has no usage yet');
  const { body } = await fx.call('GET', PAGE, { params: { projectId: 'walnut' }, query: { paired: '1', usage: '1' } });
  assert.deepEqual([body.usage.totals.turns, body.usage.totals.inputTokens], [3, 150]);
  assert.deepEqual(body.usage.milestones.map((row) => [row.key, row.turns]), [['m1', 3]]);
  const lab = body.activity[1];
  assert.deepEqual([lab.usage.turns, lab.usage.inputTokens, typeof lab.usageAt], [2, 50, 'string']);
  assert.ok(!('rows' in lab.usage), 'a relay\'s share is its totals; its rows only join the sums');
});

test('without usage=1 the page leaves the usage block out and carries each slice\'s and milestone\'s sums', async () => {
  const fx = boot();
  fx.session('c-soil', 'Digging the soil', { homeRelayId: SELF, projectId: fx.ids.walnut, sliceId: fx.ids.s1, setAt: AT });
  const tokens = createTokenUsageService({ db: fx.db, logger: quiet });
  const parsed = normalizeTurnTokenUsageReport({ conversationId: 'c-soil', turnId: 'turn-1', runId: 'run-1', models: [{ model: 'composer-2', inputTokens: 100, outputTokens: 7 }] });
  tokens.recordTurn({ conversationId: 'c-soil', provider: 'cursor', billing: '', report: parsed.report });
  for (const query of [{}, { usage: '0' }, { usage: 'yes' }]) {
    const { status, body } = await fx.call('GET', PAGE, { params: { projectId: 'walnut' }, query });
    assert.equal(status, 200);
    assert.ok(!('usage' in body) && !('unpairedUsage' in body), JSON.stringify(query));
    assert.deepEqual(Object.keys(body.usageSums).sort(), ['measure', 'milestones', 'releaseGroups', 'slices']);
    const slice = body.usageSums.slices[fx.ids.s1];
    assert.deepEqual([slice.turns, slice.inputTokens, slice.outputTokens], [1, 100, 7]);
    assert.ok(!('key' in slice) && !('sliceId' in slice) && !('milestoneId' in slice), 'sums alone, by id');
    assert.deepEqual(Object.values(body.usageSums.milestones).map((sums) => sums.turns), [1]);
    assert.deepEqual([body.activity[0].usage.turns, body.activity[0].usage.inputTokens], [1, 100], 'each relay\'s share stays');
  }
  const asked = (await fx.call('GET', PAGE, { params: { projectId: 'walnut' }, query: { usage: '1' } })).body;
  assert.deepEqual(asked.usageSums.slices[fx.ids.s1].turns, asked.usage.slices[0].turns, 'the same sums as the block');
});

test('unknown, moved and read-only projects', async () => {
  const fx = boot();
  const missing = await fx.call('GET', PAGE, { params: { projectId: 'nowhere' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, E.notFound);
  const draft = await fx.call('GET', PAGE, { params: { projectId: 'sketch' } });
  assert.equal(draft.status, 200);
  assert.deepEqual([draft.body.readOnly, draft.body.readOnlyReason, draft.body.verifications], [true, 'draft', []]);
  assert.equal(draft.body.importPending, false, 'a draft no import made: no Confirm or Discard');
  const at = '2026-12-01T10:00:00.000Z';
  fx.db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, project_ref_json) VALUES (?, ?, ?, ?, ?)`)
    .run('c-import', 'Project import: sketch', at, at, JSON.stringify({ projectId: draft.body.project.id, importer: 1 }));
  const imported = await fx.call('GET', PAGE, { params: { projectId: 'sketch' } });
  assert.equal(imported.body.importPending, true, 'an import\'s draft: Discard, and Confirm once proposed');
  assert.deepEqual([imported.body.importState, imported.body.importConversationId], ['stopped', 'c-import'], 'no turn, not proposed: it waits on the owner');
  assert.equal(draft.body.importState, null);
  assert.equal((await fx.call('GET', PAGE, { params: { projectId: 'walnut' } })).body.importPending, false);
  const read = fx.parts.service;
  fx.parts.service = () => ({ ...read(), readProject: () => { throw new ProjectError(E.moved, 'moved', { homeRelayId: PAIRED.relayId }); } });
  const moved = await fx.call('GET', PAGE, { params: { projectId: 'walnut' } });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.code, E.moved);
  assert.deepEqual(moved.body.details.relay, { name: 'lab-relay', url: 'https://relay-b.example.test' });
});

test('a project on its way to another relay reads as moving; a move left open for long shows when it started', async () => {
  const fx = boot();
  fx.db.prepare('UPDATE projects SET moving_at = ? WHERE id = ?').run(AT, fx.ids.walnut);
  const moving = await fx.call('GET', PAGE, { params: { projectId: 'walnut' } });
  assert.equal(moving.status, 200);
  assert.deepEqual([moving.body.readOnly, moving.body.readOnlyReason, moving.body.moveStuck], [true, 'moving', null]);
  fx.service.moves.setNote((projectId) => (projectId === fx.ids.walnut ? { since: AT, toRelayId: PAIRED.relayId } : null));
  const stuck = await fx.call('GET', PAGE, { params: { projectId: 'walnut' } });
  assert.deepEqual(stuck.body.moveStuck, { since: AT, toRelayId: PAIRED.relayId });
});

test('older changes: a page before a change number, with more while rows are left', async () => {
  const fx = boot();
  for (let i = 0; i < HISTORY_PAGE + 5; i += 1) fx.service.editSlice(owner, 'walnut', 's2', { title: `Seeds ${i}` });
  const { body } = await fx.call('GET', PAGE, { params: { projectId: 'walnut' } });
  assert.equal(body.history.entries.length, HISTORY_PAGE);
  assert.equal(body.history.more, true);
  const older = await fx.call('GET', HISTORY, { params: { projectId: 'walnut' }, query: { before: String(body.history.before) } });
  assert.equal(older.status, 200);
  assert.ok(older.body.entries.every((row) => row.seq < body.history.before));
  assert.equal(older.body.more, false);
  assert.equal((await fx.call('GET', HISTORY, { params: { projectId: 'walnut' }, query: { before: 'x' } })).status, 400);
});

test('a released claim keeps the owner\'s note on the page, at most 500 characters, and the relay\'s note when a session ended; an agent\'s own words and other moves to ready stay named only', () => {
  const entry = (actor, extra = {}) => ({
    seq: 9, at: AT, action: 'slice.state', actor, milestoneId: 'mil_x', sliceId: 'slc_x',
    before: { state: 'in_progress', claimed: { conversationId: 'c-one' } }, after: { state: 'ready', claimed: null, note: 'claim released by the owner: quiet' }, ...extra,
  });
  assert.equal(pageHistoryRow(entry({ kind: 'person' }), SELF).after.note, 'claim released by the owner: quiet');
  const agents = [{ kind: 'agent', relayId: SELF, conversationId: 'c-one' }, { kind: 'agent', relayId: PAIRED.relayId, conversationId: 'c-far' }, { kind: 'peer', relayId: PAIRED.relayId }];
  for (const actor of agents) {
    assert.equal(pageHistoryRow(entry(actor, { after: { state: 'ready', note: 'done here, over to you' } }), SELF).after.note, true, JSON.stringify(actor));
    assert.equal(pageHistoryRow(entry(actor, { after: { state: 'ready', note: 'claim released: session deleted' } }), SELF).after.note, 'claim released: session deleted', JSON.stringify(actor));
  }
  const row = pageHistoryRow(entry({ kind: 'agent', relayId: SELF, conversationId: 'c-one' }, { after: { state: 'ready', note: 'claim released: session archived' } }), SELF);
  assert.deepEqual([row.who, row.before.state, row.before.claimed, row.after.state, row.after.note], ['home_agent', 'in_progress', true, 'ready', 'claim released: session archived']);
  assert.equal(pageHistoryRow(entry({ kind: 'person' }, { after: { state: 'ready', note: `${'x'.repeat(500)}TAIL` } }), SELF).after.note, 'x'.repeat(500));
  assert.equal(pageHistoryRow(entry({ kind: 'person' }, { before: { state: 'planned' } }), SELF).after.note, true, 'planned → ready');
  assert.equal(pageHistoryRow(entry({ kind: 'person' }, { after: { state: 'dropped', note: 'not needed' } }), SELF).after.note, true, 'in_progress → dropped');
  assert.equal(pageHistoryRow(entry({ kind: 'person' }, { action: 'slice.update' }), SELF).after.note, true, 'another action');
});

test('the page\'s history shows an automatic release\'s note: a session archived gives its slice back', async () => {
  const fx = boot();
  const agent = { kind: 'agent', relayId: SELF, conversationId: 'c-one', calledAs: 'c-one', rights: [], lineage: [] };
  fx.service.setSliceState(agent, 'walnut', 's2', { state: 'in_progress' });
  fx.service.setSliceState(agent, 'walnut', 's2', { state: 'ready', note: 'claim released: session archived' });
  const { body } = await fx.call('GET', PAGE, { params: { projectId: 'walnut' } });
  const line = body.history.entries.at(-1);
  assert.deepEqual([line.action, line.who, line.before.state, line.after.state, line.after.note], ['slice.state', 'home_agent', 'in_progress', 'ready', 'claim released: session archived']);
});

test('Check again: one check per slice at a time, a retry after a failure, another project\'s slice 404, 503 before the tool is ready', async () => {
  const fx = boot();
  const early = await fx.call('POST', CHECK, { params: { projectId: 'walnut', sliceId: 's1' } });
  assert.equal(early.status, 503);
  assert.equal(early.body.code, 'PROJECT_RECHECK_UNAVAILABLE');
  let runs = 0;
  let release;
  let fail = false;
  fx.parts.useCheckAgain(async (actor, projectId, sliceId) => {
    runs += 1;
    assert.equal(actor.kind, 'person');
    await new Promise((resolve) => { release = resolve; });
    if (fail) throw new ProjectError(E.recheckExpired, 'expired');
    return { projectId, sliceId, result: 'ok', checkedAt: AT, applied: true };
  });
  // A double click, or a second tab: one check, both answered.
  const one = fx.call('POST', CHECK, { params: { projectId: 'walnut', sliceId: 's1' } });
  const two = fx.call('POST', CHECK, { params: { projectId: fx.ids.walnut, sliceId: fx.ids.s1 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs, 1, 'the second click joins the running check');
  release();
  const [a, b] = await Promise.all([one, two]);
  assert.deepEqual([a.body.result, b.body.result], ['ok', 'ok']);
  // A failure does not stay: the next click checks again.
  fail = true;
  const failing = fx.call('POST', CHECK, { params: { projectId: 'walnut', sliceId: 's1' } });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const failed = await failing;
  assert.equal(failed.status, 410);
  assert.equal(failed.body.code, E.recheckExpired);
  fail = false;
  const retry = fx.call('POST', CHECK, { params: { projectId: 'walnut', sliceId: 's1' } });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.equal((await retry).body.result, 'ok');
  assert.equal(runs, 3);
  const foreign = await fx.call('POST', CHECK, { params: { projectId: 'walnut', sliceId: fx.ids.sketchS1 } });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.code, E.sliceNotFound);
  assert.equal(runs, 3);
});

test('dismissing a warning and its undo are the person\'s: an agent token and a paired relay are refused, a missing commit is a 400, a stale one a 409, and nothing is written', async () => {
  const fx = boot();
  const worker = { kind: 'agent', relayId: SELF, conversationId: 'c-one', calledAs: 'c-one', rights: [], lineage: [] };
  fx.service.setSliceState(worker, 'walnut', 's1', { state: 'in_progress' });
  fx.service.setSliceState(worker, 'walnut', 's1', { state: 'implemented', commit: 'a'.repeat(40) });
  const rows = () => fx.db.prepare(`SELECT action FROM project_history WHERE action LIKE 'slice.warning_%'`).all().map((row) => row.action);
  const params = { projectId: 'walnut', sliceId: 's1' };
  const routes = [
    ['/api/projects/:projectId/slices/:sliceId/warnings/dismiss', { kind: 'commit_check', note: 'checked by hand', commit: 'a'.repeat(40) }, ['slice.warning_dismiss']],
    ['/api/projects/:projectId/slices/:sliceId/warnings/undismiss', { kind: 'commit_check', commit: 'a'.repeat(40) }, ['slice.warning_dismiss', 'slice.warning_undismiss']],
  ];
  for (const [path, body, after] of routes) {
    const before = rows();
    for (const principal of [agentPrincipal('c-one'), peerPrincipal(PAIRED)]) {
      const refused = await fx.call('POST', path, { params, body, principal });
      assert.equal(refused.status, 403, path);
      assert.equal(refused.body.code, CODES.forbidden, path);
      assert.deepEqual(rows(), before, `${path}: nothing written`);
    }
    // The person too names the commit the page showed: none is a 400, another one a 409.
    const { commit: _commit, ...without } = body;
    const none = await fx.call('POST', path, { params, body: without });
    assert.deepEqual([none.status, none.body.code], [400, E.invalid], `${path}: ${JSON.stringify(none.body)}`);
    assert.match(none.body.error || none.body.message || '', /commit is required/, path);
    const stale = await fx.call('POST', path, { params, body: { ...body, commit: 'b'.repeat(40) } });
    assert.deepEqual([stale.status, stale.body.code], [409, E.conflict], path);
    assert.deepEqual(rows(), before, `${path}: nothing written`);
    const own = await fx.call('POST', path, { params, body });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual(rows(), after, path);
  }
});

test('the project tool registers its "Check again" on the parts: a slice with no pending check answers NO_RECHECK', async () => {
  const fx = boot();
  const tool = createProjectTool({ parts: fx.parts, registry: { list: () => [], get: () => null }, client: { request: async () => { throw new Error('none'); } }, logger: quiet });
  fx.parts.outbox?.()?.stop?.();
  assert.ok(tool);
  const answer = await fx.call('POST', CHECK, { params: { projectId: 'walnut', sliceId: 's1' } });
  assert.equal(answer.status, 404);
  assert.equal(answer.body.code, E.noRecheck);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PROJECT_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { RELAY_EVENT_PROJECT_REOPENED_TYPE } from '../../shared/relay-events.mjs';
import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { pageHistoryRow } from '../services/project-page.mjs';
import { PROJECT_ERRORS as E, PROJECT_LIMITS, ProjectError } from '../services/project-service.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { createRelayEventService } from '../services/relay-event-service.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// The owner's Reopen of a verified slice: POST
// /api/projects/:projectId/slices/:sliceId/reopen.

const SELF = 'instance-bench';
const AT = '2026-12-01T08:00:00.000Z';
const COMMIT = 'c'.repeat(40);
const NOTE = 'The import drops the last row.';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const PAGE = '/api/projects/:projectId';
const REOPEN = '/api/projects/:projectId/slices/:sliceId/reopen';

// walnut: m1 with s1 verified by the owner at COMMIT, its commit check ok,
// and s2 implemented. With `events`, this relay's relay event service; with
// `client`, the paired relay's answers.
function boot({ events = false, client = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const relayEvents = events ? createRelayEventService({
    db,
    stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
    relayName: () => 'bench-relay',
    now: () => Date.parse(AT),
    setTimer: () => null,
    clearTimer() {},
    logger: quiet,
  }) : null;
  const parts = createProjectParts({ db, selfRelayId: () => SELF, relayEvents, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut', goal: 'A quiet garden' });
  service.addMilestone(owner, 'walnut', { key: 'm1', title: 'Beds' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's1', title: 'Soil' });
  service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's2', title: 'Seeds' });
  service.updateProject(owner, 'walnut', { state: 'active' });
  for (const key of ['s1', 's2']) {
    service.setSliceState(owner, 'walnut', key, { state: 'in_progress' });
    service.setSliceState(owner, 'walnut', key, { state: 'implemented', commit: COMMIT });
  }
  service.setSliceState(owner, 'walnut', 's1', { state: 'verified', commit: COMMIT, checkNote: 'ran the suite' });
  const read = () => service.readProject('walnut', { historyLimit: 0 });
  const s1 = read().milestones[0].slices[0];
  const check = { result: 'ok', checkedAt: AT, remote: 'origin', ref: 'refs/remotes/origin/main' };
  db.prepare('UPDATE project_slices SET verified_json = ?, commit_check = ?, commit_checked_at = ? WHERE id = ?')
    .run(JSON.stringify({ ...s1.verified, check }), 'ok', AT, s1.id);
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  registerProjectRoutes(app, {
    auth: (_req, _res, next) => next(),
    db,
    parts,
    conversationGroups: null,
    remoteRelayRegistry: { selfName: () => 'bench-relay', list: () => [PAIRED] },
    remoteRelayClient: client || { async request() { throw new Error('no paired relay in this test'); } },
    remoteRelayInbound: { listRelays: () => [PAIRED], selfNames: () => ['bench-relay'], inboundEnabled: () => true },
    logger: quiet,
  });
  async function call(method, path, { body = {}, headers = {}, params = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers, params, query: {} }, principal), res);
    return captured;
  }
  const slice = (key) => read().milestones[0].slices.find((row) => row.key === key);
  const reopen = (body, { key = 's1', ...options } = {}) => call('POST', REOPEN, { params: { projectId: 'walnut', sliceId: key }, body, ...options });
  const rows = () => db.prepare('SELECT * FROM project_slices ORDER BY key').all();
  const historyCount = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  return { db, parts, service, call, slice, reopen, rows, historyCount, check };
}

// Nothing changed: the slices and the history as they were.
function unchanged(fx, before) {
  assert.deepEqual(fx.rows(), before.rows);
  assert.equal(fx.historyCount(), before.history);
}
const snapshot = (fx) => ({ rows: fx.rows(), history: fx.historyCount() });

test('Reopen to in_progress: the slice is the owner\'s again; its commit and check leave the slice and the page and stay in history with the reason', async () => {
  const fx = boot();
  const before = fx.slice('s1');
  assert.deepEqual([before.state, before.verified.commit, before.commitCheck], ['verified', COMMIT, 'ok']);
  const lastSeq = fx.db.prepare('SELECT MAX(seq) AS seq FROM project_history').get().seq;
  const answer = await fx.reopen({ state: 'in_progress', note: NOTE, version: before.version });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const { historySeq, ...rest } = answer.body;
  assert.deepEqual(rest, { ok: true, projectId: fx.service.readProject('walnut').project.id, sliceId: before.id, state: 'in_progress', version: before.version + 1, told: [] });
  assert.ok(Number.isInteger(historySeq) && historySeq > lastSeq, `historySeq ${historySeq} follows ${lastSeq}`);
  const after = fx.slice('s1');
  assert.deepEqual([after.state, after.verified, after.commitCheck, after.commitCheckedAt], ['in_progress', null, 'none', null]);
  assert.equal(after.claimed.kind, 'person');
  const page = (await fx.call('GET', PAGE, { params: { projectId: 'walnut' } })).body;
  const shown = page.milestones[0].slices.find((row) => row.key === 's1');
  assert.deepEqual([shown.state, shown.verified, shown.commitCheck, shown.commitCheckedAt ?? null], ['in_progress', null, 'none', null]);
  assert.equal(JSON.stringify(shown).includes('refs/remotes/origin/main'), false, 'no check line on the slice');
  // History: who, the note, and the commit and check it took from the slice.
  const row = fx.service.readHistory('walnut', { limit: 1 }).entries.at(-1);
  assert.equal(row.action, 'slice.state');
  assert.equal(row.actor.kind, 'person');
  assert.deepEqual([row.before.state, row.before.verified.commit, row.before.verified.check.result, row.before.commitCheck], ['verified', COMMIT, 'ok', 'ok']);
  assert.deepEqual([row.after.state, row.after.verified, row.after.commitCheck, row.after.note], ['in_progress', null, 'none', NOTE]);
  const line = page.history.entries.at(-1);
  assert.deepEqual([line.action, line.who, line.before.state, line.before.commitCheck, line.after.state, line.after.commitCheck, line.after.note],
    ['slice.state', 'owner', 'verified', 'ok', 'in_progress', 'none', NOTE]);
});

test('the page shows only the owner\'s reason for a reopen, at most 500 characters; an agent\'s row of the same shape and other notes stay named only', () => {
  const entry = (actor, extra = {}) => ({
    seq: 9, at: AT, action: 'slice.state', actor, milestoneId: 'mil_x', sliceId: 'slc_x',
    before: { state: 'verified', commitCheck: 'ok' }, after: { state: 'in_progress', commitCheck: 'none', note: `${'x'.repeat(500)}TAIL` }, ...extra,
  });
  assert.equal(pageHistoryRow(entry({ kind: 'person' }), SELF).after.note, 'x'.repeat(500));
  for (const actor of [{ kind: 'agent', relayId: SELF, conversationId: 'c-one' }, { kind: 'agent', relayId: PAIRED.relayId, conversationId: 'c-far' }, { kind: 'peer', relayId: PAIRED.relayId }]) {
    assert.equal(pageHistoryRow(entry(actor), SELF).after.note, true, JSON.stringify(actor));
  }
  assert.equal(pageHistoryRow(entry({ kind: 'person' }, { before: { state: 'implemented' } }), SELF).after.note, true, 'not leaving verified');
  assert.equal(pageHistoryRow(entry({ kind: 'person' }, { action: 'slice.edit' }), SELF).after.note, true, 'another action');
});

test('Reopen to implemented: the work on record stays, the verification goes; the milestone closed by the verify opens again', async () => {
  const fx = boot();
  fx.service.setSliceState(owner, 'walnut', 's2', { state: 'verified', checkNote: 'looked at it' });
  fx.service.closeMilestone(owner, 'walnut', 'm1');
  const version = fx.slice('s2').version;
  const answer = await fx.reopen({ state: 'implemented', note: NOTE, version }, { key: 's2' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.state, answer.body.version, answer.body.milestoneReopened], ['implemented', version + 1, true]);
  const after = fx.slice('s2');
  assert.deepEqual([after.state, after.verified, after.commitCheck, after.implemented.commit], ['implemented', null, 'none', COMMIT]);
  assert.equal(fx.service.readProject('walnut', { historyLimit: 0 }).milestones[0].state, 'open');
});

test('Reopen of a verified slice in a parked milestone: the milestone stays parked, and the answer names no milestone reopened', async () => {
  const fx = boot();
  fx.service.addMilestone(owner, 'walnut', { key: 'later', title: 'Hedge' });
  fx.service.addSlice(owner, 'walnut', { milestone: 'later', key: 's3', title: 'Privet' });
  fx.service.setSliceState(owner, 'walnut', 's3', { state: 'in_progress' });
  fx.service.setSliceState(owner, 'walnut', 's3', { state: 'implemented', commit: COMMIT });
  fx.service.setSliceState(owner, 'walnut', 's3', { state: 'verified', commit: COMMIT, checkNote: 'looked at it' });
  fx.service.parkMilestone(owner, 'walnut', 'later');
  const later = () => fx.service.readProject('walnut', { historyLimit: 0 }).milestones.find((row) => row.key === 'later');
  const version = later().slices[0].version;
  const answer = await fx.reopen({ state: 'implemented', note: NOTE, version }, { key: 's3' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.state, answer.body.version, 'milestoneReopened' in answer.body], ['implemented', version + 1, false]);
  assert.deepEqual([later().state, later().slices[0].state], ['parked', 'implemented']);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM project_history WHERE action = ?').get('milestone.reopen').n, 0);
});

test('a stale version answers 409 PROJECT_CONFLICT and changes nothing', async () => {
  const fx = boot();
  const before = snapshot(fx);
  const stale = await fx.reopen({ state: 'in_progress', note: NOTE, version: fx.slice('s1').version - 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, E.conflict);
  unchanged(fx, before);
});

test('a slice that is not verified answers 409 PROJECT_NOT_VERIFIED, also back to in_progress from implemented; a code the paired relays know', async () => {
  const fx = boot();
  const before = snapshot(fx);
  const s2 = fx.slice('s2');
  const refused = await fx.reopen({ state: 'in_progress', note: NOTE, version: s2.version }, { key: 's2' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, E.notVerified);
  assert.equal(refused.body.code, 'PROJECT_NOT_VERIFIED');
  assert.deepEqual([refused.body.details.state, refused.body.details.version], ['implemented', s2.version]);
  unchanged(fx, before);
  assert.ok(REMOTE_RELAY_PROJECT_ERROR_CODES.includes(E.notVerified));
});

test('the body: a state other than in_progress or implemented, or no whole version, is PROJECT_INVALID; no note PROJECT_NOTE_REQUIRED; a longer one PROJECT_TOO_LONG', async () => {
  const fx = boot();
  const before = snapshot(fx);
  const version = fx.slice('s1').version;
  for (const state of ['dropped', 'planned', 'ready', 'verified', '', undefined, 5]) {
    const answer = await fx.reopen({ state, note: NOTE, version });
    assert.equal(answer.status, 400, String(state));
    assert.equal(answer.body.code, E.invalid, String(state));
  }
  for (const bad of [undefined, '3', 1.5, null]) {
    const answer = await fx.reopen({ state: 'in_progress', note: NOTE, version: bad });
    assert.equal(answer.status, 400, String(bad));
    assert.equal(answer.body.code, E.invalid);
  }
  for (const note of [undefined, '', '   ']) {
    const answer = await fx.reopen({ state: 'implemented', note, version });
    assert.equal(answer.status, 400);
    assert.equal(answer.body.code, E.noteRequired);
  }
  const long = await fx.reopen({ state: 'implemented', note: 'n'.repeat(PROJECT_LIMITS.note + 1), version });
  assert.equal(long.status, 400);
  assert.equal(long.body.code, E.tooLong);
  unchanged(fx, before);
});

test('a moving project answers PROJECT_MOVING and an archived one PROJECT_ARCHIVED; nothing changes', async () => {
  const fx = boot();
  const version = fx.slice('s1').version;
  const id = fx.slice('s1').id;
  fx.db.prepare('UPDATE projects SET moving_at = ?').run(AT);
  let before = snapshot(fx);
  const moving = await fx.reopen({ state: 'in_progress', note: NOTE, version });
  assert.equal(moving.status, 503);
  assert.equal(moving.body.code, E.moving);
  unchanged(fx, before);
  fx.db.prepare('UPDATE projects SET moving_at = NULL').run();
  fx.service.updateProject(owner, 'walnut', { archived: true });
  before = snapshot(fx);
  const archived = await fx.reopen({ state: 'in_progress', note: NOTE, version }, { key: id });
  assert.equal(archived.status, 409);
  assert.equal(archived.body.code, E.archived);
  unchanged(fx, before);
});

test('a moved project answers PROJECT_MOVED with the relay it went to', async () => {
  const fx = boot();
  const read = fx.parts.service;
  fx.parts.service = () => ({ ...read(), readProject: () => { throw new ProjectError(E.moved, 'moved', { homeRelayId: PAIRED.relayId }); } });
  const moved = await fx.reopen({ state: 'in_progress', note: NOTE, version: 1 });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.code, E.moved);
  assert.equal(moved.body.details.homeRelayId, PAIRED.relayId);
});

test('a paused project does not hold the owner', async () => {
  const fx = boot();
  fx.service.updateProject(owner, 'walnut', { state: 'paused' });
  const answer = await fx.reopen({ state: 'in_progress', note: NOTE, version: fx.slice('s1').version });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(fx.slice('s1').state, 'in_progress');
});

test('an unknown slice, or another project\'s, answers PROJECT_SLICE_NOT_FOUND', async () => {
  const fx = boot();
  fx.service.createProject(owner, { key: 'sketch', name: 'Sketch' });
  fx.service.addMilestone(owner, 'sketch', { key: 'm1', title: 'Lines' });
  fx.service.addSlice(owner, 'sketch', { milestone: 'm1', key: 'p1', title: 'Pencil' });
  const foreign = fx.service.readProject('sketch', { historyLimit: 0 }).milestones[0].slices[0].id;
  for (const key of ['nope', foreign]) {
    const answer = await fx.reopen({ state: 'in_progress', note: NOTE, version: 1 }, { key });
    assert.equal(answer.status, 404, key);
    assert.equal(answer.body.code, E.sliceNotFound);
  }
});

// Each refusal on its own: 403, and the slice stays verified.
async function refused(fx, options) {
  const before = snapshot(fx);
  const answer = await fx.reopen({ state: 'in_progress', note: NOTE, version: fx.slice('s1').version }, options);
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.forbidden);
  unchanged(fx, before);
}

test('refused: a paired relay with its own key', async () => {
  await refused(boot(), { principal: peerPrincipal(PAIRED) });
});

test('refused: an agent session\'s token', async () => {
  await refused(boot(), { principal: agentPrincipal('c-one') });
});

test('refused: a CLI token', async () => {
  await refused(boot(), { principal: CLI_AGENT_PRINCIPAL });
});

test('refused: another relay that sends this relay\'s owner token', async () => {
  await refused(boot(), { headers: { 'x-oar-remote-origin': PAIRED.relayId } });
});

test('the service: an agent does not reopen a verified slice (PROJECT_OWNER_ONLY)', () => {
  const fx = boot();
  const before = snapshot(fx);
  for (const state of ['in_progress', 'implemented']) {
    assert.throws(
      () => fx.service.setSliceState({ kind: 'agent', relayId: SELF, conversationId: 'c-one' }, 'walnut', 's1', { state, note: NOTE }),
      (error) => error.code === E.ownerOnly,
    );
  }
  unchanged(fx, before);
});

test('the reopen ends the slice\'s live re-check job and drift watch here; another slice\'s go on', async () => {
  const fx = boot();
  const outbox = fx.parts.outbox();
  outbox.stop();
  const project = fx.service.readProject('walnut').project.id;
  const [s1, s2] = [fx.slice('s1').id, fx.slice('s2').id];
  const insert = fx.db.prepare(`INSERT INTO project_outbox (home_relay_id, project_id, kind, write_id, action, body_json, conversation_id, queued_at, state, outcome_json)
    VALUES (?, ?, 'recheck', ?, 'commit_check_result', ?, 'c-one', ?, ?, ?)`);
  const watch = JSON.stringify({ check: fx.check, watch: { until: '2026-12-31T00:00:00.000Z' } });
  insert.run(SELF, project, 'w-job-1', JSON.stringify({ commit: COMMIT, sliceId: s1 }), AT, 'queued', null);
  insert.run(SELF, project, 'w-watch-1', JSON.stringify({ commit: COMMIT, sliceId: s1 }), AT, 'applied', watch);
  insert.run(SELF, project, 'w-job-2', JSON.stringify({ commit: COMMIT, sliceId: s2 }), AT, 'queued', null);
  const answer = await fx.reopen({ state: 'in_progress', note: NOTE, version: fx.slice('s1').version });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const jobs = Object.fromEntries(fx.db.prepare('SELECT * FROM project_outbox ORDER BY seq').all()
    .map((row) => [row.write_id, [row.state, JSON.parse(row.outcome_json || 'null')]]));
  assert.deepEqual(jobs['w-job-1'], ['refused', { reopened: true }]);
  assert.equal(jobs['w-watch-1'][0], 'applied');
  assert.equal(jobs['w-watch-1'][1].watch.ended, 'reopened');
  assert.deepEqual(jobs['w-job-2'], ['queued', null]);
  fx.parts.stop?.();
});

test('the reopen stands when ending the re-checks fails', async () => {
  const fx = boot();
  fx.parts.outbox = () => ({ endRechecks() { throw new Error('disk'); } });
  const answer = await fx.reopen({ state: 'implemented', note: NOTE, version: fx.slice('s1').version });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(fx.slice('s1').state, 'implemented');
});

// s3 worked by agents: c-maker here implemented it, a session of the paired
// relay booked it verified.
function agentSlice(fx, { maker = 'c-maker', checker = { relayId: PAIRED.relayId, conversationId: 'c-lab' } } = {}) {
  for (const id of [maker, checker.relayId === SELF ? checker.conversationId : null].filter(Boolean)) {
    fx.db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, id, AT, AT);
  }
  fx.service.addSlice(owner, 'walnut', { milestone: 'm1', key: 's3', title: 'Water' });
  fx.service.setSliceState({ kind: 'agent', relayId: SELF, conversationId: maker }, 'walnut', 's3', { state: 'in_progress' });
  fx.service.setSliceState({ kind: 'agent', relayId: SELF, conversationId: maker }, 'walnut', 's3', { state: 'implemented', commit: COMMIT, branch: 'feat/water' });
  fx.service.setSliceState({ kind: 'agent', ...checker, lineage: [] }, 'walnut', 's3', { state: 'verified', commit: COMMIT, checkNote: 'ran it' });
}
const reopenedRows = (fx) => fx.db.prepare('SELECT watcher_conversation_id AS to_id FROM relay_events WHERE type = ? ORDER BY id').all(RELAY_EVENT_PROJECT_REOPENED_TYPE).map((row) => row.to_id);

test('Reopen tells the sessions that worked on the slice: this relay\'s at once by a relay event, a paired relay\'s pending through the pairing; the answer names them', async () => {
  const requests = [];
  const fx = boot({ events: true, client: { async request(entry, method, path, options) { requests.push({ relayId: entry.relayId, method, path, args: options.body.args }); return { ok: true, told: true }; } } });
  agentSlice(fx);
  const s3 = fx.slice('s3');
  const answer = await fx.reopen({ state: 'implemented', note: NOTE, version: s3.version }, { key: 's3' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.told.map((entry) => [entry.relay, entry.conversationId, entry.outcome]), [['this', 'c-maker', 'told'], ['paired', 'c-lab', 'pending']]);
  assert.deepEqual(reopenedRows(fx), ['c-maker']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests.map((call) => [call.relayId, call.method, call.path]), [[PAIRED.relayId, 'POST', '/api/remote-projects/reopened']]);
  assert.deepEqual([requests[0].args.conversationId, requests[0].args.roles, requests[0].args.state, requests[0].args.ownerNote, requests[0].args.homeRelayId], ['c-lab', ['verified'], 'implemented', NOTE, SELF]);
});

test('Reopen: an archived session is skipped without an error; a failing paired relay never fails the reopen; an agent\'s own state moves tell nobody', async () => {
  const fx = boot({ events: true, client: { async request() { throw new Error('socket hang up'); } } });
  agentSlice(fx, { checker: { relayId: SELF, conversationId: 'c-check' } });
  fx.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run('c-maker');
  const answer = await fx.reopen({ state: 'in_progress', note: NOTE, version: fx.slice('s3').version }, { key: 's3' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.told.map((entry) => [entry.conversationId, entry.outcome, entry.reason ?? null]), [['c-maker', 'skipped', 'gone'], ['c-check', 'told', null]]);
  assert.deepEqual(reopenedRows(fx), ['c-check']);
  // The agents take it on again, verify it and move it: no notice.
  const maker = { kind: 'agent', relayId: SELF, conversationId: 'c-other' };
  fx.service.setSliceState(maker, 'walnut', 's3', { state: 'implemented', commit: COMMIT, branch: 'feat/water' });
  fx.service.setSliceState({ kind: 'agent', relayId: SELF, conversationId: 'c-check', lineage: [] }, 'walnut', 's3', { state: 'verified', commit: COMMIT, checkNote: 'ran it again' });
  assert.deepEqual(reopenedRows(fx), ['c-check']);
  // A paired relay that fails: the reopen stands, its session pending.
  const fx2 = boot({ events: true, client: { async request() { throw new Error('socket hang up'); } } });
  agentSlice(fx2);
  const other = await fx2.reopen({ state: 'implemented', note: NOTE, version: fx2.slice('s3').version }, { key: 's3' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(fx2.slice('s3').state, 'implemented');
});

test('a slice verified with external evidence: the page shows it, the owner reopens it as any other, and an agent session\'s token is refused as today', async () => {
  const fx = boot();
  const external = { repo: 'https://example.com/acme/tool.git', branch: 'main', note: 'ran its tests' };
  fx.service.setSliceState(owner, 'walnut', 's2', { state: 'verified', commit: COMMIT, checkNote: 'ran its tests', external });
  const page = (await fx.call('GET', PAGE, { params: { projectId: 'walnut' } })).body;
  const shown = page.milestones[0].slices.find((row) => row.key === 's2');
  assert.deepEqual(shown.verified.external, { ...external, checked: 'unchecked' });
  const before = snapshot(fx);
  const agent = await fx.reopen({ state: 'implemented', note: NOTE, version: fx.slice('s2').version }, { key: 's2', principal: agentPrincipal('c-one') });
  assert.equal(agent.body.code, CODES.forbidden);
  unchanged(fx, before);
  const answer = await fx.reopen({ state: 'implemented', note: NOTE, version: fx.slice('s2').version }, { key: 's2' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([fx.slice('s2').state, fx.slice('s2').verified], ['implemented', null]);
});

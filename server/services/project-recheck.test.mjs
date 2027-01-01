import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { INBOX_REMOTE_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_PROJECT_ERROR_CODES,
  REMOTE_RELAY_PROJECT_OUTBOX_CODES as OUTBOX_CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS,
  REMOTE_RELAY_PROJECT_RECHECK_PATHS as RECHECK_PATHS,
} from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { PROJECT_OUTBOX_LIMITS, RECHECK_ACTION, createProjectOutbox } from './project-outbox.mjs';
import {
  DRIFT_WATCH_FIRST_MS,
  DRIFT_WATCH_KEEP_MS,
  DRIFT_WATCH_PER_TICK,
  DRIFT_WATCH_TICK_MS,
  DRIFT_WRITE_SUFFIX,
  createProjectDriftWatch,
} from './project-drift-watch.mjs';
import { commitCheckAnswer } from './project-peer.mjs';
import { createProjectCommitPendingCard } from './project-commit-pending-card.mjs';
import { createProjectParts, createProjectTool } from './project-tool.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { asOwner, peerPrincipal } from './relay-principal-test-harness.mjs';
import { registerProjectRoutes } from '../routes/project-routes.mjs';
import { RemoteRelayError, remoteRelayHttpError } from './remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';

// ─── Fixtures: three relays in one process ──────────────────────────────────
//
// tin keeps "quince" (m1: s1 implemented by the owner, s2 ready) with a repo;
// oak's session c-b verifies, and oak keeps the re-check job; elm is a third
// relay (and where quince may move). A call between relays goes through the
// real dispatcher on both sides. oak's checker answers `w.results` in turn.

const NAMES = ['tin', 'oak', 'elm'];
const IDS = Object.fromEntries(NAMES.map((name) => [name, `relay-${name}-id`]));
const AT = '2026-12-01T08:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const COMMIT_TWO = 'b'.repeat(40);
const REPO = { url: 'https://example.test/quince.git', branch: 'main' };
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const PATHS = { ...REMOTE_RELAY_PROJECT_PEER_PATHS, ...RECHECK_PATHS };

function addConversation(db, id, workspace = '/home/dev/work') {
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, configured_workspace_root_path) VALUES (?, ?, ?, ?, ?)').run(id, id, AT, AT, workspace);
}

function sessionToken(conversationId) {
  return tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId });
}

function makeRelay(w, name) {
  const db = new Database(':memory:');
  applySchema(db);
  const relay = { name, db, unlocks: new Set(), checks: 0, emitted: [], logs: [], events: [], told: [] };
  const fake = {
    async checkCommit(args) {
      relay.checks += 1;
      relay.checkArgs = args;
      await w.during?.(name);
      const next = w.results.length > 1 ? w.results.shift() : w.results[0];
      return { result: next, ...(next === 'pending' ? { reason: w.reason || 'ref_missing' } : {}), remote: 'origin', ref: `refs/remotes/origin/${args?.repo?.branch || 'main'}`, ...(w.refTip ? { refTip: w.refTip } : {}), checkedAt: new Date(w.clock.now).toISOString() };
    },
  };
  relay.parts = createProjectParts({
    db,
    selfRelayId: () => IDS[name],
    checker: name === 'oak' && w.options.realChecker ? null : fake,
    emit: (event) => relay.emitted.push(event),
    relayEvents: { recordProjectOutbox: (event) => relay.told.push(event) },
    now: () => w.clock.now,
    logger: { log: (line) => relay.logs.push(String(line)), warn: (line) => relay.logs.push(String(line)) },
  });
  relay.entries = NAMES.filter((other) => other !== name).map((other) => ({
    id: `r-${other}`, relayId: IDS[other], name: `${other}-test`, url: `https://${other}.example.test`, permission: 'full', epoch: 0,
  }));
  relay.entry = (other) => relay.entries.find((entry) => entry.relayId === IDS[other]);
  relay.registry = {
    list: () => relay.entries,
    get: (id) => relay.entries.find((entry) => entry.id === id) || null,
    resolve: (query) => {
      const wanted = String(query || '').replace(/^@/, '').toLowerCase();
      const found = relay.entries.find((entry) => entry.name.toLowerCase() === wanted);
      return found ? { relay: found } : { error: 'unknown', names: relay.entries.map((entry) => entry.name) };
    },
    selfIdentity: () => ({ relayId: IDS[name], name: `${name}-test`, version: '0.9.40', remoteRelays: { protocol: 1, inbound: true, projects: 1 } }),
    selfName: () => `${name}-test`,
    instanceId: () => IDS[name],
    agentRights: null,
  };
  let uuid = 0;
  relay.randomUUID = () => `${name}-id-${++uuid}`;
  relay.client = { request: (entry, method, route, opts = {}) => w.route(name, entry, method, route, opts) };
  relay.dispatcher = createRemoteRelayDispatcher({
    registry: relay.registry,
    client: relay.client,
    localClient: { request: async () => { throw new RemoteRelayError(CODES.offline, 'not part of this test'); } },
    getAgentSessionsSettings: () => ({ enabled: true }),
    repository: {
      hasUnlock: (conversationId, entryId) => relay.unlocks.has(`${conversationId}\n${entryId}`),
      hasContactFrom: () => false,
      getConversationOrigin: () => null,
      listActiveLocalSessions: () => [],
    },
    db,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'checker', provider: 'claude', mode: 'agent', hops: 0, origins: [] }),
    requestApproval: async () => true,
    now: () => w.clock.now,
    logger: { log: (line) => relay.logs.push(String(line)), warn: (line) => relay.logs.push(String(line)) },
    emitStatusEvent: (event) => relay.events.push(event),
    randomUUID: relay.randomUUID,
    projects: relay.parts,
  });
  relay.outbox = relay.parts.outbox();
  relay.outbox.stop();
  relay.unlock = (conversationId, other) => relay.unlocks.add(`${conversationId}\n${relay.entry(other).id}`);
  relay.run = (action, args = {}, { conversationId = 'c-b' } = {}) => relay.dispatcher.dispatch({ conversationId, action, args, req: sessionToken(conversationId) });
  relay.peerFrom = (from, action, body) => relay.dispatcher.projectPeer({
    action,
    req: tagPrincipal({ headers: {}, body: structuredClone(body) }, peerPrincipal(relay.entry(from))),
    inbound: { inboundEnabled: () => true },
  });
  // The project tool beside the dispatcher's, for the owner's "Check again".
  relay.tool = () => {
    const tool = createProjectTool({ parts: relay.parts, registry: relay.registry, client: relay.client, randomUUID: relay.randomUUID, logger: quiet });
    relay.outbox.stop();
    return tool;
  };
  relay.jobs = () => db.prepare(`SELECT * FROM project_outbox WHERE kind = 'recheck' ORDER BY seq`).all().map((row) => ({
    ...row, body: JSON.parse(row.body_json), outcome: row.outcome_json ? JSON.parse(row.outcome_json) : null,
  }));
  relay.slice = (projectId, key) => db.prepare('SELECT * FROM project_slices WHERE project_id = ? AND key = ?').get(projectId, key);
  relay.history = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  return relay;
}

function world(options = {}) {
  // A real checker stamps the real time.
  const w = { options, clock: { now: options.realChecker ? Date.now() : Date.parse('2026-12-01T10:00:00.000Z') }, log: [], offline: new Set(), before: [], after: [], results: ['pending'] };
  w.route = async (from, entry, method, route, opts) => {
    const to = NAMES.find((name) => IDS[name] === entry?.relayId);
    const record = { from, to, method, path: route, body: opts.body ?? null };
    w.log.push(record);
    for (const hook of w.before) await hook(record);
    if (!to || w.offline.has(to)) throw new RemoteRelayError(CODES.offline, `relay ${entry?.name} is not reachable (ECONNREFUSED)`, { detail: 'ECONNREFUSED' });
    const target = w[to];
    if (method === 'GET' && route === '/api/relay/identity') return target.registry.selfIdentity();
    const action = Object.keys(PATHS).find((key) => PATHS[key] === route);
    if (method !== 'POST' || !action) throw remoteRelayHttpError(entry, 404, { ok: false, error: 'Not found' });
    const reply = await target.dispatcher.projectPeer({
      action,
      req: tagPrincipal({ headers: {}, body: structuredClone(opts.body ?? {}) }, peerPrincipal(target.entry(from))),
      inbound: { inboundEnabled: () => true },
    });
    for (const hook of w.after) await hook(record, reply);
    if (reply.status !== 200) throw remoteRelayHttpError(entry, reply.status, reply.body);
    return reply.body;
  };
  for (const name of NAMES) w[name] = makeRelay(w, name);
  const tin = w.tin.parts.service();
  tin.createProject(owner, { key: 'quince', name: 'Quince Orchard' });
  tin.updateProject(owner, 'quince', { repo: options.repo || REPO });
  tin.addMilestone(owner, 'quince', { key: 'm1', title: 'Planting' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's1', title: 'Holes' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's2', title: 'Saplings', state: 'ready' });
  w.quince = tin.readProject('quince').project;
  w.s1 = w.tin.slice(w.quince.id, 's1');
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress' });
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', commit: options.commit || COMMIT, branch: 'main' });
  addConversation(w.oak.db, 'c-b', options.workspace);
  w.oak.unlock('c-b', 'tin');
  w.verify = (extra = {}) => w.oak.run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: 's1', state: 'verified', commit: options.commit || COMMIT, check_note: 'ran it', ...extra });
  w.stored = () => w.tin.slice(w.quince.id, 's1');
  w.sent = (route) => w.log.filter((row) => row.path === route);
  return w;
}

// A verified slice with a pending check, and oak's job for it; an hour
// later, so its first run is due (`due: false` stays at the verify).
async function verifiedPending(w, { due = true } = {}) {
  const answer = await w.verify();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.stored().state, 'verified');
  assert.equal(w.stored().commit_check, 'pending');
  const [job] = w.oak.jobs();
  assert.ok(job, 'a job was made');
  if (due) w.clock.now += HOUR;
  return job;
}

// ─── The job ─────────────────────────────────────────────────────────────────

test('a pending check makes one job on the verifier: ids, commit, repo and lineage root, never a path; ok and failed checks make none', async () => {
  const w = world();
  const job = await verifiedPending(w);
  assert.equal(job.home_relay_id, IDS.tin);
  assert.equal(job.project_id, w.quince.id);
  assert.equal(job.action, RECHECK_ACTION);
  assert.equal(job.state, 'queued');
  assert.deepEqual(job.body, { commit: COMMIT, repo: REPO, conversationId: 'c-b', sliceId: w.s1.id });
  assert.equal(job.body_json.includes('/home/dev/work'), false);
  // The job never holds a write queue back.
  assert.equal(w.oak.outbox.waiting(IDS.tin, w.quince.id), 0);
  assert.deepEqual(w.oak.outbox.pending(IDS.tin, w.quince.id), []);

  const other = world();
  other.results = ['ok'];
  assert.equal((await other.verify()).status, 200);
  assert.deepEqual(other.oak.jobs().map((row) => row.state), ['applied'], 'an ok check needs no job, only a settled drift watch');
});

test('the next pass runs the check in the verifying session\'s checkout and delivers ok; the home stores it on the verified slice', async () => {
  const w = world();
  const job = await verifiedPending(w);
  const before = w.stored();
  w.results = ['ok'];
  await w.oak.outbox.pass();
  const [done] = w.oak.jobs();
  assert.equal(done.state, 'applied', JSON.stringify(done.outcome));
  assert.equal(done.outcome.check.result, 'ok');
  const after = w.stored();
  assert.equal(after.state, 'verified');
  assert.equal(after.commit_check, 'ok');
  assert.equal(after.version, before.version + 1);
  assert.equal(JSON.parse(after.verified_json).check.result, 'ok');
  // What went out: the result, its time, the remote and the ref; no reason, path or git text.
  const [sent] = w.sent(RECHECK_PATHS.commit_check_result);
  assert.deepEqual(Object.keys(sent.body.check).sort(), ['checkedAt', 'ref', 'remote', 'result']);
  assert.equal(sent.body.writeId, job.write_id);
  assert.equal(JSON.stringify(sent.body).includes('/home/dev/work'), false);
  const history = w.tin.db.prepare(`SELECT * FROM project_history WHERE action = 'slice.commit_check'`).all();
  assert.equal(history.length, 1);
});

test('a pending re-run only counts an attempt; the job runs at most hourly', async () => {
  const w = world();
  await verifiedPending(w);
  const checks = w.oak.checks;
  await w.oak.outbox.pass();
  assert.equal(w.oak.checks, checks + 1);
  await w.oak.outbox.pass();
  assert.equal(w.oak.checks, checks + 1, 'not again within the hour');
  w.clock.now += HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.oak.checks, checks + 2);
  const [job] = w.oak.jobs();
  assert.equal(job.state, 'queued');
  assert.equal(job.attempts, 2);
  assert.deepEqual(w.sent(RECHECK_PATHS.commit_check_result), []);
  assert.equal(w.stored().commit_check, 'pending');
});

test('after 7 days without a definitive result the job ends expired and the slice keeps pending', async () => {
  const w = world();
  await verifiedPending(w);
  w.clock.now += PROJECT_OUTBOX_LIMITS.recheckKeepMs - HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].state, 'queued');
  w.clock.now += 2 * HOUR;
  await w.oak.outbox.pass();
  const [job] = w.oak.jobs();
  assert.equal(job.state, 'expired');
  assert.equal(job.outcome.code, OUTBOX_CODES.recheckExpired);
  assert.equal(w.stored().commit_check, 'pending');
});

test('the first run comes an hour after the verify, which has just checked', async () => {
  const w = world();
  await verifiedPending(w, { due: false });
  const checks = w.oak.checks;
  await w.oak.outbox.pass();
  assert.equal(w.oak.checks, checks, 'not right after the verify');
  w.clock.now += HOUR - 1000;
  await w.oak.outbox.pass();
  assert.equal(w.oak.checks, checks, 'not within the hour');
  w.clock.now += 1000;
  await w.oak.outbox.pass();
  assert.equal(w.oak.checks, checks + 1);
  assert.equal(w.oak.jobs()[0].attempts, 1);
});

test('check_commit on a job past its week answers PROJECT_RECHECK_EXPIRED and runs nothing, before the sweep settled it and after', async () => {
  const w = world();
  await verifiedPending(w);
  const ask = () => w.oak.peerFrom('tin', 'check_commit', { projectId: w.quince.id, sliceId: w.s1.id });
  const checks = w.oak.checks;
  w.clock.now += PROJECT_OUTBOX_LIMITS.recheckKeepMs;
  const early = await ask();
  assert.equal(early.status, 410, JSON.stringify(early.body));
  assert.equal(early.body.code, E.recheckExpired);
  assert.ok(REMOTE_RELAY_PROJECT_ERROR_CODES.includes(E.recheckExpired));
  assert.equal(w.oak.jobs()[0].state, 'queued', 'the sweep has not run');
  assert.equal(w.oak.checks, checks, 'no git ran');
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].state, 'expired');
  const late = await ask();
  assert.equal(late.status, 410);
  assert.equal(late.body.code, E.recheckExpired);
  assert.equal(w.oak.checks, checks, 'no git ran');
  // The owner's "Check again" on the home gets the same code.
  await assert.rejects(w.tin.tool().checkAgain(owner, 'quince', 's1'), (error) => error.code === E.recheckExpired);
  assert.equal(w.stored().commit_check, 'pending');
});

test('a side that does not know a code the verifier answers sees a plain refusal, not a crash', async () => {
  const w = world();
  await verifiedPending(w);
  w.before.push((record) => {
    if (record.path === RECHECK_PATHS.check_commit) {
      throw remoteRelayHttpError(w.tin.entry('oak'), 410, { ok: false, code: 'PROJECT_FROM_A_LATER_VERSION', error: 'a code this relay does not know' });
    }
  });
  await assert.rejects(w.tin.tool().checkAgain(owner, 'quince', 's1'), (error) => {
    assert.ok(error instanceof RemoteRelayError, `${error?.name}: ${error?.message}`);
    assert.equal(error.remoteBody?.code, 'PROJECT_FROM_A_LATER_VERSION');
    return true;
  });
  assert.equal(w.stored().commit_check, 'pending');
});

// ─── Delivery ────────────────────────────────────────────────────────────────

test('a later not_on_target keeps the slice verified with that result, and it drops out of progress', async () => {
  const w = world();
  await verifiedPending(w);
  const progress = () => w.tin.parts.service().readProject('quince').progress;
  assert.deepEqual([progress().verified, progress().total, progress().pendingChecks, progress().label], [1, 2, 1, '1 of 2 verified']);
  w.results = ['not_on_target'];
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].state, 'applied');
  const stored = w.stored();
  assert.equal(stored.state, 'verified');
  assert.equal(stored.commit_check, 'not_on_target');
  assert.equal(JSON.parse(stored.verified_json).check.result, 'not_on_target');
  assert.deepEqual([progress().verified, progress().total, progress().pendingChecks, progress().label], [0, 2, 0, '0 of 2 verified']);
});

test('two results race: the first definitive one wins, the second is superseded and changes nothing', async () => {
  const w = world();
  const job = await verifiedPending(w);
  const result = (writeId, value) => w.tin.peerFrom('oak', RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: { result: value, checkedAt: AT }, writeId, origin: { conversationId: 'c-b' },
  });
  const first = await result(job.write_id, 'ok');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.commitCheck, 'ok');
  const stored = w.stored();
  const history = w.tin.history();
  const second = await result('another-write', 'missing');
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.superseded, true);
  assert.deepEqual(w.stored(), stored);
  assert.equal(w.tin.history(), history);
  // The same write id again: the first answer, duplicate.
  const again = await result(job.write_id, 'missing');
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.commitCheck, 'ok');
  assert.deepEqual(w.stored(), stored);
});

test('a result from a relay other than the one that made the check is refused', async () => {
  const w = world();
  await verifiedPending(w);
  const stored = w.stored();
  const reply = await w.tin.peerFrom('elm', RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: { result: 'ok', checkedAt: AT }, writeId: 'w-elm', origin: { conversationId: 'c-x' },
  });
  assert.equal(reply.status, 404);
  assert.equal(reply.body.code, E.noRecheck);
  assert.ok(REMOTE_RELAY_PROJECT_ERROR_CODES.includes(E.noRecheck));
  assert.deepEqual(w.stored(), stored);
  // The home logs the refusal once, with its code only.
  const lines = w.tin.logs.filter((line) => line.includes(`peer ${RECHECK_ACTION}`));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], new RegExp(`^\\[remote-relays\\] peer ${RECHECK_ACTION} relay=\\S+ → ${E.noRecheck}$`));
});

test('a write id past the limit is refused and changes nothing: over 120 sent characters, or over 200 with the relay\'s id', async () => {
  const w = world();
  await verifiedPending(w);
  const stored = w.stored();
  const history = w.tin.history();
  const results = () => w.tin.db.prepare('SELECT COUNT(*) AS n FROM project_write_results').get().n;
  const kept = results();
  const sent = await w.tin.peerFrom('oak', RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: { result: 'ok', checkedAt: AT }, writeId: 'w'.repeat(121), origin: { conversationId: 'c-b' },
  });
  assert.equal(sent.status, 400);
  assert.equal(sent.body.code, E.invalid);
  // The owner path's namespace (`<relay>:owner:<sent>`) is not a re-check's.
  const owner = await w.tin.peerFrom('oak', RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: { result: 'ok', checkedAt: AT }, writeId: 'owner:w-1', origin: { conversationId: 'c-b' },
  });
  assert.equal(owner.status, 400);
  assert.equal(owner.body.code, E.invalid);
  assert.equal(owner.body.details?.field, 'writeId');
  const peer = { kind: 'peer', relayId: IDS.oak, conversationId: 'c-b', relayName: 'oak-test', rights: [] };
  assert.throws(
    () => w.tin.parts.service().applyCommitRecheck(peer, w.quince.id, w.s1.id, { commit: COMMIT, check: { result: 'ok', checkedAt: AT } }, { writeId: `${IDS.oak}:${'w'.repeat(200 - IDS.oak.length)}` }),
    (error) => error.code === E.tooLong && error.details?.field === 'writeId',
  );
  assert.deepEqual(w.stored(), stored);
  assert.equal(w.tin.history(), history);
  assert.equal(results(), kept);
});

test('a result dated more than 5 minutes ahead of the home\'s clock is refused and changes nothing', async () => {
  const w = world();
  await verifiedPending(w);
  const reply = await w.tin.peerFrom('oak', RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: { result: 'ok', checkedAt: new Date(w.clock.now + 10 * 60 * 1000).toISOString() }, writeId: 'w-ahead', origin: { conversationId: 'c-b' },
  });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.code, E.invalid);
  assert.equal(w.stored().commit_check, 'pending');
});

test('the home is offline: the job keeps its result, runs git no more, and delivers when the home answers', async () => {
  const w = world();
  await verifiedPending(w);
  w.results = ['ok'];
  w.offline.add('tin');
  await w.oak.outbox.pass();
  let [job] = w.oak.jobs();
  assert.equal(job.state, 'queued');
  assert.equal(job.outcome.check.result, 'ok');
  const checks = w.oak.checks;
  w.clock.now += 2 * HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.oak.checks, checks, 'a definitive result stops the checks');
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  [job] = w.oak.jobs();
  assert.equal(job.state, 'applied');
  assert.equal(w.stored().commit_check, 'ok');
});

test('applied on the home, its answer lost, sent again: the duplicate ends the job applied', async () => {
  const w = world();
  await verifiedPending(w);
  w.results = ['ok'];
  w.after.push((record) => {
    if (record.path === RECHECK_PATHS.commit_check_result) throw new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' });
  });
  await w.oak.outbox.pass();
  assert.equal(w.stored().commit_check, 'ok', 'the home applied it');
  assert.equal(w.oak.jobs()[0].state, 'queued', 'no answer: the job waits');
  w.after.length = 0;
  await w.oak.outbox.pass();
  const [job] = w.oak.jobs();
  assert.equal(job.state, 'applied', JSON.stringify(job.outcome));
  assert.equal(job.outcome.duplicate, true);
});

function moveProject(w, key, from, to) {
  const tables = ['projects', 'project_milestones', 'project_slices', 'project_links', 'project_groups'];
  const src = w[from].db;
  const project = src.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  const column = (table) => (table === 'projects' ? 'id' : 'project_id');
  for (const table of tables) {
    for (const row of src.prepare(`SELECT * FROM ${table} WHERE ${column(table)} = ?`).all(project.id)) {
      const names = Object.keys(row);
      w[to].db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((name) => row[name]));
    }
  }
  src.pragma('foreign_keys = OFF');
  for (const table of [...tables, 'project_history', 'project_write_results', 'project_verifications'].reverse()) {
    src.prepare(`DELETE FROM ${table} WHERE ${column(table)} = ?`).run(project.id);
  }
  src.pragma('foreign_keys = ON');
  src.prepare('INSERT INTO project_redirects (id, key, home_relay_id, moved_at) VALUES (?, ?, ?, ?)').run(project.id, project.key, IDS[to], AT);
}

test('PROJECT_MOVED: the job follows the project only once the new home looked it up', async () => {
  const w = world();
  await verifiedPending(w);
  w.results = ['ok'];
  moveProject(w, 'quince', 'tin', 'elm');
  // elm answers who it is, then not the result itself.
  w.before.push((record) => {
    if (record.to === 'elm' && record.path === RECHECK_PATHS.commit_check_result) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  await w.oak.outbox.pass();
  let [job] = w.oak.jobs();
  assert.equal(job.state, 'queued');
  assert.equal(job.home_relay_id, IDS.tin, 'not looked up: it stays');
  assert.ok(w.log.some((row) => row.to === 'elm' && row.path === RECHECK_PATHS.commit_check_result), 'the move was followed');
  w.before.length = 0;
  await w.oak.outbox.pass();
  [job] = w.oak.jobs();
  assert.equal(job.state, 'applied', JSON.stringify(job.outcome));
  assert.equal(job.home_relay_id, IDS.elm);
  assert.equal(w.elm.slice(w.quince.id, 's1').commit_check, 'ok');
});

test('an unpaired home holds the job; pairing again delivers it', async () => {
  const w = world();
  await verifiedPending(w);
  w.results = ['ok'];
  const entry = w.oak.entry('tin');
  w.oak.entries = w.oak.entries.filter((item) => item !== entry);
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].state, 'held');
  w.oak.entries.push(entry);
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].state, 'applied');
});

test('a pairing lowered to read while a result waits: nothing is sent, the job ends refused with the permission code', async () => {
  const w = world();
  await verifiedPending(w);
  w.results = ['ok'];
  w.offline.add('tin');
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].outcome.check.result, 'ok', 'a definitive result waits');
  w.offline.delete('tin');
  w.oak.entry('tin').permission = 'read';
  const sentBefore = w.log.length;
  await w.oak.outbox.pass();
  const [job] = w.oak.jobs();
  assert.equal(job.state, 'refused', JSON.stringify(job.outcome));
  assert.equal(job.outcome.code, CODES.forbidden);
  assert.equal(job.outcome.check.result, 'ok');
  assert.deepEqual(w.log.slice(sentBefore), [], 'no request went out');
  assert.equal(w.stored().commit_check, 'pending');
});

// ─── The owner's verification ───────────────────────────────────────────────

test('a pending verification takes the result in its evidence; the slice and its version stay, and the owner\'s answer still works', async () => {
  const w = world();
  const tin = w.tin.parts.service();
  tin.editSlice(owner, 'quince', 's1', { ownerVerifies: true });
  const answer = await w.verify();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const { verifications: [waiting] } = tin.pendingVerifications('quince');
  assert.equal(waiting.evidence.check.result, 'pending');
  assert.equal(w.oak.jobs().length, 1, 'awaiting the owner: a job too');
  const before = w.stored();
  w.results = ['ok'];
  w.clock.now += HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].state, 'applied');
  const after = w.stored();
  assert.equal(after.state, 'implemented');
  assert.equal(after.version, before.version);
  const { verifications: [updated] } = tin.pendingVerifications('quince');
  assert.equal(updated.evidence.check.result, 'ok');
  assert.equal(updated.sliceVersion, waiting.sliceVersion);
  const decided = tin.decideVerification(owner, 'quince', waiting.verificationId, { decision: 'verify' }, { version: before.version });
  assert.equal(decided.state, 'verified');
  assert.equal(w.stored().commit_check, 'ok');
});

test('a result in a pending verification\'s evidence refreshes an open card once; a duplicate or a later result does not', async () => {
  const w = world();
  w.tin.parts.service().editSlice(owner, 'quince', 's1', { ownerVerifies: true });
  assert.equal((await w.verify()).status, 200);
  const [job] = w.oak.jobs();
  const told = () => w.tin.emitted.filter((event) => event === INBOX_REMOTE_CHANGED_EVENT).length;
  w.tin.emitted.length = 0;
  w.results = ['ok'];
  w.clock.now += HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].state, 'applied');
  assert.equal(told(), 1, JSON.stringify(w.tin.emitted));
  const result = (writeId) => w.tin.peerFrom('oak', RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: { result: 'missing', checkedAt: AT }, writeId, origin: { conversationId: 'c-b' },
  });
  assert.equal((await result(job.write_id)).body.duplicate, true);
  assert.equal((await result('a-later-write')).body.superseded, true);
  assert.equal(told(), 1, 'nothing more to show');
});

// ─── What a delivery passes ─────────────────────────────────────────────────

test('each delivery gets the audit line of a write on the verifier, a refusal before sending too', async () => {
  const w = world();
  const job = await verifiedPending(w);
  w.results = ['ok'];
  await w.oak.outbox.pass();
  const lines = () => w.oak.events.filter((event) => event.type === 'remote_relay' && event.action === RECHECK_ACTION);
  const [line] = lines();
  assert.ok(line, JSON.stringify(w.oak.events));
  assert.equal(line.result, `recheck ${job.write_id.slice(0, 8)} applied`);
  assert.equal(line.ok, true);
  assert.equal(line.relayId, w.oak.entry('tin').id);
  assert.equal(line.conversationId, 'c-b');

  const lowered = world();
  await verifiedPending(lowered);
  lowered.results = ['ok'];
  lowered.oak.entry('tin').permission = 'read';
  await lowered.oak.outbox.pass();
  const [refused] = lowered.oak.events.filter((event) => event.type === 'remote_relay' && event.action === RECHECK_ACTION);
  assert.ok(refused);
  assert.equal(refused.ok, false);
  assert.match(refused.result, new RegExp(`${CODES.forbidden}$`));
});

test('a result from a relay whose pairing the home removed is refused at the peer key, and changes nothing', async () => {
  const w = world();
  await verifiedPending(w);
  const stored = w.stored();
  const history = w.tin.history();
  const gone = w.tin.entry('oak');
  w.tin.entries = w.tin.entries.filter((item) => item !== gone);
  const reply = await w.tin.dispatcher.projectPeer({
    action: RECHECK_ACTION,
    req: tagPrincipal({ headers: {}, body: { args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: { result: 'ok', checkedAt: AT }, writeId: 'w-gone', origin: { conversationId: 'c-b' } } }, peerPrincipal(gone)),
    inbound: { inboundEnabled: () => true },
  });
  assert.equal(reply.status, 403, JSON.stringify(reply.body));
  assert.equal(reply.body.code, CODES.peerKeyRequired);
  // The job's own delivery meets the same door.
  w.results = ['ok'];
  await w.oak.outbox.pass();
  assert.notEqual(w.oak.jobs()[0].state, 'applied');
  assert.deepEqual(w.stored(), stored);
  assert.equal(w.tin.history(), history);
});

test('a burst of 50 copies of one result: the first applies, the rest change nothing', async () => {
  const w = world();
  const job = await verifiedPending(w);
  const result = () => w.tin.peerFrom('oak', RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: { result: 'ok', checkedAt: AT }, writeId: job.write_id, origin: { conversationId: 'c-b' },
  });
  const first = await result();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const stored = w.stored();
  const history = w.tin.history();
  const results = w.tin.db.prepare('SELECT COUNT(*) AS n FROM project_write_results').get().n;
  const replies = await Promise.all(Array.from({ length: 49 }, () => result()));
  for (const reply of replies) {
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.duplicate, true);
  }
  assert.deepEqual(w.stored(), stored);
  assert.equal(w.tin.history(), history);
  assert.equal(w.tin.db.prepare('SELECT COUNT(*) AS n FROM project_write_results').get().n, results);
});

test('the log lines of a delivery name no repo, path or reason, on either side', async () => {
  const w = world({ workspace: '/home/dev/quince-checkout' });
  await verifiedPending(w);
  await w.oak.outbox.pass();
  w.results = ['ok'];
  w.clock.now += HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.stored().commit_check, 'ok');
  const home = w.tin.logs.filter((line) => line.includes(RECHECK_ACTION));
  assert.ok(home.length > 0, 'the home keeps its line');
  const verifier = w.oak.logs.filter((line) => line.includes(RECHECK_ACTION));
  assert.ok(verifier.length > 0, 'the verifier\'s audit line');
  for (const line of [...w.tin.logs, ...w.oak.logs]) {
    for (const secret of [REPO.url, 'example.test/quince', 'quince-checkout', '/home/dev', 'ref_missing', 'refs/remotes', COMMIT]) {
      assert.equal(line.includes(secret), false, `${secret} in: ${line}`);
    }
  }
});

// ─── check_commit and "Check again" ─────────────────────────────────────────

test('check_commit runs only for a job held for the asking home and that slice', async () => {
  const w = world();
  await verifiedPending(w);
  const ask = (from, body) => w.oak.peerFrom(from, 'check_commit', body);
  const none = await ask('tin', { projectId: w.quince.id, sliceId: 'slc_unknown' });
  assert.equal(none.status, 404);
  assert.equal(none.body.code, E.noRecheck);
  const foreign = await ask('elm', { projectId: w.quince.id, sliceId: w.s1.id });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.code, E.noRecheck);
  const checks = w.oak.checks;
  const mine = await ask('tin', { projectId: w.quince.id, sliceId: w.s1.id, repo: { url: 'https://example.test/other.git', branch: 'x' }, commit: 'b'.repeat(40) });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.deepEqual(Object.keys(mine.body).filter((key) => !['ok', 'relay'].includes(key)).sort(), ['checkedAt', 'ref', 'remote', 'result']);
  assert.equal(mine.body.result, 'pending');
  assert.equal(w.oak.checks, checks + 1);
  assert.equal(w.oak.jobs()[0].body.repo.url, REPO.url, 'the job\'s repo, never the call\'s');
});

test('check_commit runs at most once per job in 10 minutes, and is refused once the job holds a definitive result', async () => {
  const w = world();
  await verifiedPending(w);
  const ask = () => w.oak.peerFrom('tin', 'check_commit', { projectId: w.quince.id, sliceId: w.s1.id });
  assert.equal((await ask()).body.result, 'pending');
  const checks = w.oak.checks;
  w.results = ['ok'];
  w.clock.now += 9 * 60 * 1000;
  const early = await ask();
  assert.equal(early.body.result, 'pending', 'the stored result');
  assert.equal(w.oak.checks, checks, 'nothing ran');
  w.clock.now += 2 * 60 * 1000;
  w.offline.add('tin');
  assert.equal((await ask()).body.result, 'ok');
  assert.equal(w.oak.checks, checks + 1);
  const ended = await ask();
  assert.equal(ended.status, 404);
  assert.equal(ended.body.code, E.noRecheck);
});

test('"Check again" is the person\'s alone; on the home it asks the verifier and applies a definitive answer', async () => {
  const w = world();
  await verifiedPending(w);
  const tool = w.tin.tool();
  await assert.rejects(tool.checkAgain({ kind: 'agent', relayId: IDS.tin, conversationId: 'c-t' }, 'quince', 's1'), (error) => error.code === E.ownerOnly);
  await assert.rejects(tool.checkAgain({ kind: 'peer', relayId: IDS.oak, conversationId: 'c-b' }, 'quince', 's1'), (error) => error.code === E.ownerOnly);
  w.results = ['ok'];
  const answer = await tool.checkAgain(owner, 'quince', 's1');
  assert.deepEqual({ result: answer.result, applied: answer.applied }, { result: 'ok', applied: true });
  assert.equal(w.stored().commit_check, 'ok');
  const [asked] = w.sent(RECHECK_PATHS.check_commit);
  assert.deepEqual(Object.keys(asked.body).filter((key) => key !== 'origin').sort(), ['projectId', 'sliceId']);
  // The job's own delivery comes second: superseded, the job ends.
  await w.oak.outbox.pass();
  const [job] = w.oak.jobs();
  assert.equal(job.state, 'refused');
  assert.equal(job.outcome.superseded, true);
  await assert.rejects(tool.checkAgain(owner, 'quince', 's1'), (error) => error.code === E.noRecheck);
});

test('"Check again" on a slice with its own target: the verifier answers the ref it ran on, and the home applies it', async () => {
  const w = world();
  w.tin.parts.service().editSlice(owner, 'quince', 's1', { targetBranch: 'side/keep' });
  await verifiedPending(w);
  w.results = ['ok'];
  const answer = await w.tin.tool().checkAgain(owner, 'quince', 's1');
  assert.deepEqual({ result: answer.result, applied: answer.applied, superseded: answer.superseded }, { result: 'ok', applied: true, superseded: undefined });
  assert.equal(w.stored().commit_check, 'ok');
  assert.equal(JSON.parse(w.stored().merged_json).branch, 'side/keep');
});

test('"Check again" from an older verifier (no slice target, no ref): it checked the project\'s branch; the answer says so, nothing is stored', async () => {
  for (const result of ['ok', 'not_on_target']) {
    const w = world();
    // The older verifier's job: no targetBranch, so it checks main.
    await verifiedPending(w);
    assert.equal(w.oak.jobs()[0].body.targetBranch, undefined);
    w.tin.parts.service().editSlice(owner, 'quince', 's1', { targetBranch: 'side/keep' });
    // And its check_commit answers only the result and its time.
    w.after.push((record, reply) => {
      if (record.path === RECHECK_PATHS.check_commit && reply.body) { delete reply.body.ref; delete reply.body.remote; }
    });
    w.results = [result];
    const answer = await w.tin.tool().checkAgain(owner, 'quince', 's1');
    assert.deepEqual({ result: answer.result, applied: answer.applied, otherBranch: answer.otherBranch, superseded: answer.superseded },
      { result, applied: false, otherBranch: true, superseded: undefined }, result);
    assert.equal(w.oak.checkArgs.repo.branch, 'main', 'it checked the project\'s branch');
    assert.equal(w.stored().commit_check, 'pending');
    // Its job's own delivery is on origin/main: superseded, still pending.
    await w.oak.outbox.pass();
    assert.equal(w.stored().commit_check, 'pending', result);
  }
});

test('a commit_pending warning of a commit in another repository (remote_mismatch), dismissed by the owner, stays gone after "Check again" and from the Inbox', async () => {
  const w = world();
  w.reason = 'remote_mismatch';
  await verifiedPending(w);
  w.clock.now += 2 * HOUR;
  const warnings = w.tin.parts.warnings();
  const kinds = () => warnings.evaluate(w.quince.id).all.map((item) => item.kind);
  const inbox = () => createProjectCommitPendingCard({ parts: w.tin.parts, now: () => w.clock.now }).items();
  assert.deepEqual(kinds(), ['commit_pending']);
  assert.equal(JSON.parse(w.stored().verified_json).check.reason, 'remote_mismatch');
  assert.equal(inbox().length, 1);
  w.tin.parts.service().dismissWarning(owner, 'quince', 's1', { kind: 'commit_pending', note: 'its commit is in another repository', commit: COMMIT });
  assert.deepEqual(kinds(), []);
  assert.deepEqual(inbox(), []);
  w.results = ['pending'];
  const answer = await w.tin.tool().checkAgain(owner, 'quince', 's1');
  assert.equal(answer.result, 'pending');
  w.clock.now += 2 * HOUR;
  assert.deepEqual(kinds(), [], 'still dismissed after Check again');
  assert.deepEqual(inbox(), []);
});

// ─── A project on this relay ─────────────────────────────────────────────────

test('a project on the verifier\'s own relay: the job stays in the same table and applies directly', async () => {
  const w = world();
  const oak = w.oak.parts.service();
  oak.createProject(owner, { key: 'medlar', name: 'Medlar' });
  oak.updateProject(owner, 'medlar', { repo: REPO });
  oak.addMilestone(owner, 'medlar', { key: 'm1', title: 'One' });
  oak.addSlice(owner, 'medlar', { milestone: 'm1', key: 'x1', title: 'X', state: 'ready' });
  oak.setSliceState(owner, 'medlar', 'x1', { state: 'in_progress' });
  oak.setSliceState(owner, 'medlar', 'x1', { state: 'implemented', commit: COMMIT, branch: 'main' });
  const answer = await w.oak.run('update_slice', { relay: 'this', project: 'medlar', slice: 'x1', state: 'verified', commit: COMMIT, check_note: 'ran it' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const [job] = w.oak.jobs();
  assert.equal(job.home_relay_id, IDS.oak);
  w.results = ['ok'];
  w.clock.now += HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].state, 'applied');
  assert.equal(oak.readProject('medlar').milestones[0].slices[0].commitCheck, 'ok');
  assert.deepEqual(w.log, [], 'nothing went to another relay');
});

// ─── Verified again: an agent's re-check ────────────────────────────────────

// Another oak session, c-c, books verified again on tin's s1 (no commit: the verified one).
function againFrom(w, relay = 'oak', conversationId = 'c-c', extra = {}) {
  addConversation(w[relay].db, conversationId);
  w[relay].unlock(conversationId, 'tin');
  return () => w[relay].run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: 's1', state: 'verified', ...extra }, { conversationId });
}

test('verified answers the commit check on its state step and at the top; a pending one says what follows', async () => {
  const w = world();
  const answer = await w.verify();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const step = answer.body.done.find((item) => item.step === 'state');
  assert.deepEqual(answer.body.commitCheck, step.commitCheck);
  assert.deepEqual(Object.keys(step.commitCheck), ['result', 'reason', 'ref', 'checkedAt', 'text']);
  assert.equal(step.commitCheck.result, 'pending');
  assert.equal(step.commitCheck.reason, 'ref_missing');
  assert.equal(step.commitCheck.text, 'Pending (ref_missing): the check has not answered yet. The relay of the verifying session runs it again hourly for 7 days; after 2 hours it shows as warning commit_pending and as an Inbox item for the owner. Fetch in a checkout of the repo and book verified again to check now.');
});

test('a pending check from a folder that is no checkout names the cause and the cwd to set; other reasons keep the fetch line', () => {
  const pending = (reason, merged = false) => commitCheckAnswer({ result: 'pending', reason, checkedAt: '2026-01-01T00:00:00.000Z' }, { merged }).text;
  assert.match(pending('not_a_repo'), /^Pending \(not_a_repo\): .* The calling session's folder is not a git work tree\. Set its cwd to a checkout of the repo \(update_session cwd, from its own relay\), fetch there and book verified again to check now\.$/);
  assert.match(pending('no_checkout'), /The calling session has no folder on its relay\. Give it a checkout of the repo as its cwd .* book verified again to check now\.$/);
  assert.match(pending('not_a_repo', true), /not a git work tree\. .* mark it merged again to check now\.$/);
  assert.match(pending('shallow'), /Fetch in a checkout of the repo and book verified again to check now\.$/);
});

test('verified again on a slice whose check is pending runs the check in the caller\'s checkout; an ok is stored, ends the job and leaves a drift watch', async () => {
  const w = world();
  const [job] = [await verifiedPending(w)];
  const before = w.stored();
  w.results = ['ok'];
  const checks = w.oak.checks;
  const answer = await againFrom(w)();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.oak.checks, checks + 1);
  assert.equal(w.oak.checkArgs.commit, COMMIT, 'the verified commit');
  const step = answer.body.done.find((item) => item.step === 'state');
  assert.equal(step.rechecked, true);
  assert.equal(answer.body.commitCheck.result, 'ok');
  assert.match(answer.body.commitCheck.text, /^Ok: /);
  const after = w.stored();
  assert.equal(after.commit_check, 'ok');
  assert.equal(after.version, before.version + 1);
  assert.equal(JSON.parse(after.verified_json).check.relayId, IDS.oak);
  const rows = w.oak.jobs();
  assert.equal(rows.find((row) => row.seq === job.seq).state, 'refused');
  assert.equal(rows.find((row) => row.seq === job.seq).outcome.replaced, true);
  assert.equal(watches(w.oak).length, 1, 'a drift watch of the ok');
  assert.equal(watches(w.oak)[0].body.conversationId, 'c-c');
  await w.oak.outbox.pass();
  assert.deepEqual(w.sent(RECHECK_PATHS.commit_check_result), [], 'the ended job sends nothing');
});

test('verified again naming the pending check\'s own commit runs the check again, the same as naming none', async () => {
  const w = world();
  await verifiedPending(w);
  w.results = ['ok'];
  const checks = w.oak.checks;
  const answer = await againFrom(w, 'oak', 'c-c', { commit: COMMIT })();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.oak.checks, checks + 1, 'the check ran again');
  assert.equal(w.oak.checkArgs.commit, COMMIT);
  assert.equal(answer.body.done.find((item) => item.step === 'state').rechecked, true);
  assert.equal(answer.body.commitCheck.result, 'ok');
  assert.equal(w.stored().commit_check, 'ok');
  assert.equal(JSON.parse(w.stored().verified_json).check.relayId, IDS.oak);
});

test('verified again that is not stored leaves no job and no watch: pending, missing, another commit; the answer shows the check, not stored', async () => {
  const w = world();
  await verifiedPending(w);
  const again = againFrom(w);
  for (const result of ['pending', 'missing']) {
    w.results = [result];
    const answer = await again();
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const step = answer.body.done.find((item) => item.step === 'state');
    assert.equal(step.unchanged, true);
    assert.match(step.note, /still pending/);
    assert.equal(answer.body.commitCheck.result, result);
    assert.match(answer.body.commitCheck.text, /Not stored\.$/);
  }
  const checks = w.oak.checks;
  const other = await againFrom(w, 'oak', 'c-d', { commit: COMMIT_TWO })();
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(w.oak.checks, checks, 'another commit runs no check');
  assert.match(other.body.done[0].note, /is not the verified commit/);
  assert.equal(other.body.commitCheck, undefined);
  assert.deepEqual(w.oak.jobs().map((row) => row.state), ['queued'], 'only the first job, still live');
  assert.equal(w.stored().commit_check, 'pending');
});

test('a refused verify on a paired relay\'s project names the checkout read on the booker\'s relay, its ref\'s tip and the fetch; the home learns no path', async () => {
  const workspace = '/home/dev/src/quince';
  const tip = { commit: 'd'.repeat(40), committedAt: '2026-11-30T05:00:00.000Z' };
  for (const result of ['not_on_target', 'missing']) {
    const w = world({ workspace });
    w.results = [result];
    w.refTip = tip;
    const before = w.tin.history();
    const answer = await w.verify();
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.code, E.commitCheckFailed, JSON.stringify(answer.body));
    const { error } = answer.body;
    assert.ok(error.includes(`The check read the checkout ${JSON.stringify(workspace)} on this relay`), error);
    assert.ok(error.includes(`its origin/main is at ${'d'.repeat(12)}, committed 2026-11-30T05:00:00.000Z (29 hours before the check)`), error);
    assert.ok(error.includes(`run git -C ${workspace} fetch origin main and book again.`), error);
    // What tin got and keeps: no path, no tip.
    const sent = JSON.stringify(w.log.filter((row) => row.to === 'tin'));
    assert.equal(sent.includes(workspace), false, sent);
    assert.equal(sent.includes('refTip') || sent.includes('d'.repeat(12)), false, sent);
    assert.equal(JSON.stringify(w.tin.logs).includes(workspace), false);
    assert.equal(JSON.stringify(w.tin.db.prepare('SELECT * FROM project_slices').all()).includes(workspace), false);
    assert.equal(w.tin.history(), before, 'nothing written on the home');
    assert.equal(w.stored().state, 'implemented');
  }
});

test('a queued verify the home refuses later is told with the same words: the caller\'s checkout, the ref\'s tip, the fetch; the home learns no path', async () => {
  const workspace = '/home/dev/src/quince';
  const w = world({ workspace });
  w.results = ['missing'];
  w.refTip = { commit: 'd'.repeat(40), committedAt: '2026-11-30T05:00:00.000Z' };
  // Read once, so the update may wait by what was read.
  assert.equal((await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id })).status, 200);
  w.offline.add('tin');
  const queued = await w.verify({ slice: w.s1.id });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  assert.ok(queued.body.queued, JSON.stringify(queued.body));
  // The row here keeps the words the caller was told; only args and the check go out.
  const row = w.oak.db.prepare(`SELECT body_json FROM project_outbox WHERE kind != 'recheck'`).get();
  assert.ok(JSON.parse(row.body_json).hint.startsWith(`The check read the checkout ${JSON.stringify(workspace)}`), row.body_json);
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  assert.equal(w.oak.told.length, 1, JSON.stringify(w.oak.told));
  const [told] = w.oak.told[0].detail.rows;
  assert.deepEqual([told.outcome, told.code], ['refused', E.commitCheckFailed]);
  assert.ok(told.reason.startsWith(`the commit check failed. The check read the checkout ${JSON.stringify(workspace)} on this relay: its origin/main is at ${'d'.repeat(12)}, committed 2026-11-30T05:00:00.000Z`), told.reason);
  assert.ok(told.reason.includes(`run git -C ${workspace} fetch origin main and book again.`), told.reason);
  const sent = JSON.stringify(w.log.filter((entry) => entry.to === 'tin'));
  assert.equal(sent.includes(workspace) || sent.includes('book again') || sent.includes('refTip'), false, sent);
  assert.equal(JSON.stringify(w.tin.db.prepare('SELECT * FROM project_slices').all()).includes('/home/dev'), false);
});

test('an old job whose check ran while a re-check stored ok sends nothing and makes no drift', async () => {
  const w = world();
  await verifiedPending(w);
  const again = againFrom(w);
  let inner = false;
  // The job's git runs; meanwhile c-c's re-check answers ok and is stored.
  w.during = async (name) => {
    if (name !== 'oak' || inner) return;
    inner = true;
    const answer = await again();
    assert.equal(answer.body.done[0].rechecked, true);
  };
  w.results = ['ok', 'missing'];
  await w.oak.outbox.pass();
  w.during = null;
  const stored = w.stored();
  assert.equal(stored.commit_check, 'ok');
  assert.equal(JSON.parse(stored.verified_json).drift, undefined);
  assert.deepEqual(w.sent(RECHECK_PATHS.commit_check_result), []);
  // A late missing sent anyway (a delivery already on its way) is no drift either.
  const [old] = w.oak.jobs();
  w.clock.now += 60 * 1000;
  const late = await w.tin.peerFrom('oak', RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, writeId: old.write_id, origin: { conversationId: 'c-b' },
    check: { result: 'missing', checkedAt: new Date(w.clock.now).toISOString(), remote: 'origin', ref: 'refs/remotes/origin/main' },
  });
  assert.equal(late.status, 200, JSON.stringify(late.body));
  assert.equal(late.body.superseded, true);
  assert.equal(JSON.parse(w.stored().verified_json).drift, undefined);
});

test('verified again from another relay: its ok is stored as that relay\'s check; the first relay\'s job is superseded at its next result', async () => {
  const w = world();
  await verifiedPending(w);
  w.results = ['ok'];
  const answer = await againFrom(w, 'elm', 'c-e')();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.match(answer.body.done[0].note, /The re-checks of the relay that made the pending check are superseded\./);
  assert.equal(JSON.parse(w.stored().verified_json).check.relayId, IDS.elm);
  w.results = ['missing'];
  await w.oak.outbox.pass();
  const [job] = w.oak.jobs();
  assert.equal(job.outcome.superseded, true);
  assert.equal(JSON.parse(w.stored().verified_json).drift, undefined);
  assert.equal(w.stored().commit_check, 'ok');
});

test('verified again on this relay\'s own project: the same, its job ends here', async () => {
  const w = world();
  medlar(w);
  addConversation(w.oak.db, 'c-c');
  const book = (conversationId) => w.oak.run('update_slice', { relay: 'this', project: 'medlar', slice: 'x1', state: 'verified', check_note: 'ran it', commit: COMMIT }, { conversationId });
  assert.equal((await book('c-b')).status, 200);
  const [job] = w.oak.jobs();
  w.results = ['ok'];
  const answer = await w.oak.run('update_slice', { relay: 'this', project: 'medlar', slice: 'x1', state: 'verified' }, { conversationId: 'c-c' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.commitCheck.result, 'ok');
  assert.equal(w.oak.jobs().find((row) => row.seq === job.seq).outcome.replaced, true);
  assert.equal(w.oak.slice(job.project_id, 'x1').commit_check, 'ok');
  assert.deepEqual(w.log, []);
});

// ─── The sweep ───────────────────────────────────────────────────────────────

test('a pass runs at most a few jobs, one at a time, and a slow check never overlaps the next sweep', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse(AT);
  const outbox = createProjectOutbox({ db, now: () => clock, setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  let running = 0;
  let most = 0;
  let runs = 0;
  const gates = [];
  outbox.setRechecker({
    run: async () => {
      runs += 1;
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => { gates.push(resolve); });
      running -= 1;
      return { check: { result: 'pending', checkedAt: AT } };
    },
    deliver: async () => ({ applied: true }),
  });
  for (let index = 1; index <= 6; index += 1) {
    outbox.addRecheck({ home: IDS.tin, projectId: 'prj_q', sliceId: `slc_${index}`, writeId: `job-${index}`, body: { commit: COMMIT, repo: REPO, conversationId: 'c-b' }, conversationId: 'c-b' });
  }
  // Opens the slow checks one by one until the pass ends.
  const drive = async (pass) => {
    let ended = false;
    void pass.then(() => { ended = true; });
    while (!ended) {
      // eslint-disable-next-line no-await-in-loop -- one slow check at a time
      await new Promise((resolve) => setImmediate(resolve));
      gates.shift()?.();
    }
  };
  clock += HOUR;
  const first = outbox.pass();
  const second = outbox.pass();
  assert.equal(second, first, 'a pass while one runs is that one');
  await drive(first);
  assert.equal(runs, 4, `at most ${PROJECT_OUTBOX_LIMITS.rechecksPerPass} per pass`);
  assert.equal(most, 1);
  clock += 1000;
  await drive(outbox.pass());
  assert.equal(runs, 6, 'the rest in the next pass');
});

// An outbox of its own with jobs for two homes: `held` results stored for
// the first ones, as a pass that could not deliver them leaves them. Its
// clock is an hour past the jobs' start, so each is due.
function sweepWorld(deliver) {
  const db = new Database(':memory:');
  applySchema(db);
  const w = { db, runs: [], delivered: [], clock: Date.parse(AT) };
  const outbox = createProjectOutbox({ db, now: () => w.clock, setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  w.outbox = outbox;
  outbox.setRechecker({
    run: async (row) => { w.runs.push(row.write_id); return { check: { result: 'pending', checkedAt: AT } }; },
    deliver: async (row) => { w.delivered.push(row.write_id); return deliver(row); },
  });
  w.add = (home, index, held = null) => {
    outbox.addRecheck({ home, projectId: 'prj_q', sliceId: `slc_${index}`, writeId: `job-${index}`, body: { commit: COMMIT, repo: REPO, conversationId: 'c-b' }, conversationId: 'c-b' });
    if (held) db.prepare('UPDATE project_outbox SET outcome_json = ? WHERE write_id = ?').run(JSON.stringify({ check: { result: held, checkedAt: AT } }), `job-${index}`);
  };
  w.state = (index) => db.prepare('SELECT state FROM project_outbox WHERE write_id = ?').get(`job-${index}`).state;
  return w;
}

test('results held for a home that does not answer never starve the other jobs: one delivery tries it, the rest of that home is skipped', async () => {
  const w = sweepWorld(() => ({ stop: 'home' }));
  for (let index = 1; index <= 5; index += 1) w.add(IDS.tin, index, 'ok');
  w.add(IDS.elm, 6);
  w.clock += HOUR;
  await w.outbox.pass();
  assert.deepEqual(w.delivered, ['job-1'], 'the home stopped after one try');
  assert.deepEqual(w.runs, ['job-6'], 'the other home\'s job ran in the same pass');
  for (let index = 1; index <= 5; index += 1) assert.equal(w.state(index), 'queued');
});

test('a delivery that sends nothing (a refusal or hold here) does not count against the pass\'s few', async () => {
  const w = sweepWorld(() => ({ applied: false, code: CODES.forbidden, unsent: true }));
  for (let index = 1; index <= 5; index += 1) w.add(IDS.tin, index, 'ok');
  w.add(IDS.elm, 6);
  w.clock += HOUR;
  await w.outbox.pass();
  for (let index = 1; index <= 5; index += 1) assert.equal(w.state(index), 'refused');
  assert.deepEqual(w.runs, ['job-6']);
});

test('boot: the sweep arms when only re-check jobs wait, on an unref\'d timer', () => {
  const db = new Database(':memory:');
  applySchema(db);
  createProjectOutbox({ db, setTimer: () => ({}), clearTimer: () => {}, logger: quiet })
    .addRecheck({ home: IDS.tin, projectId: 'prj_q', sliceId: 'slc_1', writeId: 'job-1', body: { commit: COMMIT, repo: REPO, conversationId: 'c-b' }, conversationId: 'c-b' });
  const realSetTimeout = globalThis.setTimeout;
  const made = [];
  globalThis.setTimeout = (fn, ms) => {
    const timer = { fn, ms, unrefed: false, unref() { this.unrefed = true; return this; } };
    made.push(timer);
    return timer;
  };
  try {
    const booted = createProjectOutbox({ db, logger: quiet });
    booted.start();
    booted.stop();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.deepEqual(made.map((timer) => [timer.ms, timer.unrefed]), [[0, true], [PROJECT_OUTBOX_LIMITS.passMs, true]]);
});

// ─── The drift watch ─────────────────────────────────────────────────────────

const watches = (relay) => relay.jobs().filter((row) => row.outcome?.watch);
const driftWatch = (w) => w.oak.parts.driftWatch();
const stopAll = (w) => { for (const name of NAMES) w[name].parts.stop(); };

// tin's s1 verified by oak's c-b with an `ok` check, and oak's watch row; a
// minute after the repo was set (a drift needs the repo unchanged since).
async function verifiedOk(w, extra = {}) {
  w.clock.now += 60 * 1000;
  w.results = ['ok'];
  const answer = await w.verify(extra);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.stored().commit_check, 'ok');
  const row = watches(w.oak).at(-1);
  assert.ok(row, 'a watch was made');
  return row;
}

function medlar(w) {
  const oak = w.oak.parts.service();
  oak.createProject(owner, { key: 'medlar', name: 'Medlar' });
  oak.updateProject(owner, 'medlar', { repo: REPO });
  oak.addMilestone(owner, 'medlar', { key: 'm1', title: 'One' });
  oak.addSlice(owner, 'medlar', { milestone: 'm1', key: 'x1', title: 'X', state: 'ready' });
  oak.setSliceState(owner, 'medlar', 'x1', { state: 'in_progress' });
  oak.setSliceState(owner, 'medlar', 'x1', { state: 'implemented', commit: COMMIT, branch: 'main' });
  return oak;
}

test('an ok verify leaves a drift watch: a settled row the outbox never runs; about daily it checks by the fetched ref and only records ok and unknown', async () => {
  const w = world();
  const row = await verifiedOk(w);
  assert.equal(row.state, 'applied');
  assert.equal(row.home_relay_id, IDS.tin);
  assert.deepEqual(row.body, { commit: COMMIT, repo: REPO, conversationId: 'c-b', sliceId: w.s1.id });
  assert.equal(row.outcome.check.result, 'ok');
  assert.equal(row.outcome.watch.until, new Date(w.clock.now + DRIFT_WATCH_KEEP_MS).toISOString());
  const checks = w.oak.checks;
  await w.oak.outbox.pass();
  assert.equal(await driftWatch(w).tick(), 0, 'not due within the day');
  assert.equal(w.oak.checks, checks);
  w.clock.now += DAY;
  assert.equal(await driftWatch(w).tick(), 1);
  assert.equal(w.oak.checks, checks + 1);
  assert.equal(w.oak.checkArgs.refProof, true);
  let [watch] = watches(w.oak);
  assert.deepEqual([watch.outcome.watch.last, watch.outcome.watch.lastRunAt], ['ok', new Date(w.clock.now).toISOString()]);
  assert.equal(await driftWatch(w).tick(), 0, 'once a day');
  w.results = ['pending'];
  w.clock.now += DAY;
  await driftWatch(w).tick();
  [watch] = watches(w.oak);
  assert.equal(watch.outcome.watch.last, 'unknown');
  assert.equal(watch.outcome.watch.ended, undefined);
  assert.deepEqual(w.sent(RECHECK_PATHS.commit_check_result), [], 'ok and unknown are never sent');
  stopAll(w);
});

test('a commit off the target branch goes once to the home as drift under write id :drift; the slice stays verified, its progress too, and the watch ends', async () => {
  const w = world();
  const row = await verifiedOk(w);
  const before = w.stored();
  const progress = w.tin.parts.service().readProject(w.quince.id).progress;
  w.results = ['not_on_target'];
  w.clock.now += DAY;
  await driftWatch(w).tick();
  const sent = w.sent(RECHECK_PATHS.commit_check_result);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.writeId, `${row.write_id}${DRIFT_WRITE_SUFFIX}`);
  assert.equal(sent[0].body.check.result, 'not_on_target');
  const after = w.stored();
  assert.deepEqual([after.state, after.commit_check, after.version], ['verified', 'ok', before.version + 1]);
  const verified = JSON.parse(after.verified_json);
  assert.equal(verified.check.result, 'ok');
  assert.deepEqual(verified.drift, { result: 'not_on_target', checkedAt: new Date(w.clock.now).toISOString(), remote: 'origin', ref: 'refs/remotes/origin/main', driftFrom: 'ok' });
  const view = w.tin.parts.service().readProject(w.quince.id);
  assert.deepEqual(view.progress, progress);
  assert.deepEqual(w.tin.parts.warnings().attach(view).warnings.map((item) => item.kind), ['commit_drift']);
  const history = w.tin.db.prepare(`SELECT after_json FROM project_history WHERE action = 'slice.commit_check'`).all();
  assert.equal(history.length, 1);
  assert.equal(JSON.parse(history[0].after_json).driftFrom, 'ok');
  assert.equal(watches(w.oak)[0].outcome.watch.ended, 'drift');
  w.clock.now += DAY;
  assert.equal(await driftWatch(w).tick(), 0, 'an ended watch runs no more');
  stopAll(w);
});

test('the home takes a drift only from the relay of the ok check, for its commit and ref, newer than it, on the repo unchanged since', async () => {
  const w = world();
  await verifiedOk(w);
  const stored = w.stored();
  w.clock.now += HOUR;
  const check = (extra = {}) => ({ result: 'not_on_target', checkedAt: new Date(w.clock.now).toISOString(), remote: 'origin', ref: 'refs/remotes/origin/main', ...extra });
  let n = 0;
  const send = (from, body) => w.tin.peerFrom(from, RECHECK_ACTION, {
    args: { project: w.quince.id, slice: w.s1.id }, commit: COMMIT, check: check(), writeId: `w-drift-${n += 1}`, origin: { conversationId: 'c-b' }, ...body,
  });
  const refused = {
    'another relay': () => send('elm', {}),
    'another commit': () => send('oak', { commit: 'b'.repeat(40) }),
    'another ref': () => send('oak', { check: check({ ref: 'refs/remotes/origin/dev' }) }),
    'no ref': () => send('oak', { check: check({ ref: undefined }) }),
    'an ok': () => send('oak', { check: check({ result: 'ok' }) }),
    'not newer': () => send('oak', { check: check({ checkedAt: AT }) }),
  };
  for (const [name, call] of Object.entries(refused)) {
    const reply = await call();
    assert.equal(reply.status, 200, `${name}: ${JSON.stringify(reply.body)}`);
    assert.equal(reply.body.superseded, true, name);
    assert.deepEqual(w.stored(), stored, name);
  }
  const taken = await send('oak', { check: check({ result: 'missing' }) });
  assert.deepEqual([taken.body.commitCheck, taken.body.drift], ['ok', 'missing']);
  const drifted = w.stored();
  assert.equal(drifted.version, stored.version + 1);
  w.clock.now += HOUR;
  const again = await send('oak', {});
  assert.equal(again.body.superseded, true, 'one drift is kept, a later one changes nothing');
  assert.deepEqual(w.stored(), drifted);
  // The repo changed after the check: no drift.
  const other = world();
  await verifiedOk(other);
  const kept = other.stored();
  other.clock.now += HOUR;
  other.tin.parts.service().updateProject(owner, other.quince.id, { repo: { ...REPO, url: 'https://example.test/quince-moved.git' } });
  other.clock.now += HOUR;
  const moved = await other.tin.peerFrom('oak', RECHECK_ACTION, {
    args: { project: other.quince.id, slice: other.s1.id }, commit: COMMIT, check: { ...check(), checkedAt: new Date(other.clock.now).toISOString() }, writeId: 'w-drift-moved', origin: { conversationId: 'c-b' },
  });
  assert.equal(moved.body.superseded, true);
  assert.deepEqual(other.stored(), kept);
  stopAll(w);
  stopAll(other);
});

test('a done project takes a drift too (it keeps commit_drift); an agent\'s other writes there are still refused', async () => {
  const w = world();
  await verifiedOk(w);
  const tin = w.tin.parts.service();
  tin.updateProject(owner, w.quince.id, { state: 'done' });
  const before = w.stored();
  w.results = ['not_on_target'];
  w.clock.now += DAY;
  await driftWatch(w).tick();
  const after = w.stored();
  assert.equal(after.version, before.version + 1);
  assert.equal(JSON.parse(after.verified_json).drift.result, 'not_on_target');
  assert.equal(watches(w.oak)[0].outcome.watch.ended, 'drift');
  assert.deepEqual(w.tin.parts.warnings().attach(tin.readProject(w.quince.id)).warnings.map((item) => item.kind), ['commit_drift']);
  stopAll(w);
  // A pending check's result on a done project: refused, as before.
  const other = world();
  await verifiedPending(other);
  other.tin.parts.service().updateProject(owner, other.quince.id, { state: 'done' });
  const kept = other.stored();
  other.results = ['ok'];
  await other.oak.outbox.pass();
  const [job] = other.oak.jobs();
  assert.equal(job.state, 'refused', JSON.stringify(job.outcome));
  assert.match(JSON.stringify(job.outcome), /PROJECT_DONE/);
  assert.deepEqual(other.stored(), kept);
  stopAll(other);
});

test('a drift the home did not take: kept and sent again without a new check; a slice reopened there ends the watch superseded', async () => {
  const w = world();
  await verifiedOk(w);
  w.results = ['missing'];
  w.offline.add('tin');
  w.clock.now += DAY;
  await driftWatch(w).tick();
  let [watch] = watches(w.oak);
  assert.equal(watch.outcome.watch.drift.result, 'missing');
  assert.equal(watch.outcome.watch.ended, undefined);
  const checks = w.oak.checks;
  // Reopened on the home meanwhile: the drift it gets is superseded.
  w.tin.parts.service().setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', note: 'again' });
  const reopened = w.stored();
  w.offline.delete('tin');
  w.clock.now += HOUR;
  await driftWatch(w).tick();
  assert.equal(w.oak.checks, checks, 'the kept drift went out, no new check');
  [watch] = watches(w.oak);
  assert.equal(watch.outcome.watch.ended, 'superseded');
  assert.equal(watch.outcome.watch.drift, undefined);
  assert.deepEqual(w.stored(), reopened);
  stopAll(w);
});

test('a watch ends after 30 days, and when a newer verify of the slice leaves its own', async () => {
  const w = world();
  const first = await verifiedOk(w);
  const tin = w.tin.parts.service();
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', note: 'again' });
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress', note: 'more' });
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', commit: COMMIT, branch: 'main' });
  const second = await verifiedOk(w);
  assert.notEqual(second.seq, first.seq);
  w.clock.now += DAY;
  const checks = w.oak.checks;
  assert.equal(await driftWatch(w).tick(), 2);
  assert.equal(w.oak.checks, checks + 1, 'only the newer one checked');
  const ended = Object.fromEntries(watches(w.oak).map((row) => [row.seq, row.outcome.watch.ended || 'open']));
  assert.deepEqual(ended, { [first.seq]: 'replaced', [second.seq]: 'open' });
  w.clock.now += DRIFT_WATCH_KEEP_MS;
  await driftWatch(w).tick();
  assert.equal(watches(w.oak).find((row) => row.seq === second.seq).outcome.watch.ended, 'expired');
  assert.equal(w.oak.checks, checks + 1, 'an expired watch runs no check');
  stopAll(w);
});

test('a project on the verifier\'s relay: its watch ends on a repo change, a reopen, or the project gone', async () => {
  const cases = {
    repo: (oak) => oak.updateProject(owner, 'medlar', { repo: { url: 'https://example.test/other.git', branch: 'main' } }),
    reopened: (oak) => oak.setSliceState(owner, 'medlar', 'x1', { state: 'implemented', note: 'again' }),
    gone: (oak) => oak.deleteProject(owner, 'medlar', { confirm: true }),
  };
  for (const [reason, change] of Object.entries(cases)) {
    const w = world();
    const oak = medlar(w);
    w.results = ['ok'];
    const answer = await w.oak.run('update_slice', { relay: 'this', project: 'medlar', slice: 'x1', state: 'verified', commit: COMMIT, check_note: 'ran it' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(watches(w.oak)[0].home_relay_id, IDS.oak);
    change(oak);
    w.results = ['not_on_target'];
    w.clock.now += DAY;
    const checks = w.oak.checks;
    await driftWatch(w).tick();
    assert.equal(watches(w.oak)[0].outcome.watch.ended, reason, reason);
    assert.equal(w.oak.checks, checks, `${reason}: no check`);
    assert.deepEqual(w.log, [], `${reason}: nothing went to another relay`);
    stopAll(w);
  }
});

test('a job\'s ok that the home took goes on as a watch; a run checks at most 3 due watches', async () => {
  const w = world();
  await verifiedPending(w);
  w.results = ['ok'];
  await w.oak.outbox.pass();
  const [done] = w.oak.jobs();
  assert.equal(done.state, 'applied');
  assert.equal(done.outcome.check.result, 'ok');
  assert.equal(done.outcome.watch.until, new Date(w.clock.now + DRIFT_WATCH_KEEP_MS).toISOString());
  // Four more watches of other slices, all due.
  const tin = w.tin.parts.service();
  for (const key of ['s3', 's4', 's5', 's6']) {
    tin.addSlice(owner, w.quince.id, { milestone: 'm1', key, title: key, state: 'ready' });
    tin.setSliceState(owner, w.quince.id, key, { state: 'in_progress' });
    tin.setSliceState(owner, w.quince.id, key, { state: 'implemented', commit: COMMIT, branch: 'main' });
    const answer = await w.oak.run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: key, state: 'verified', commit: COMMIT, check_note: 'ran it' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  }
  assert.equal(watches(w.oak).length, 5);
  w.clock.now += DAY;
  assert.equal(await driftWatch(w).tick(), DRIFT_WATCH_PER_TICK);
  assert.equal(await driftWatch(w).tick(), 2);
  assert.equal(await driftWatch(w).tick(), 0);
  stopAll(w);
});

// ─── The owner's reopen ──────────────────────────────────────────────────────

const REOPEN = '/api/projects/:projectId/slices/:sliceId/reopen';

// The owner's project routes on a relay, called as the project page calls them.
function ownerRoutes(relay) {
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (route, ...handlers) => routes.set(`${method.toUpperCase()} ${route}`, handlers.at(-1));
  registerProjectRoutes(app, { auth: (_req, _res, next) => next(), db: relay.db, parts: relay.parts, conversationGroups: null, logger: quiet });
  return async (route, { body = {}, params = {} } = {}) => {
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await routes.get(`POST ${route}`)(asOwner({ body, headers: {}, params, query: {} }), res);
    return captured;
  };
}

test('a job ended while its check runs sends nothing, and stays ended', async () => {
  const w = world();
  const job = await verifiedPending(w);
  w.results = ['not_on_target'];
  w.during = () => w.oak.outbox.endRechecks(IDS.tin, w.quince.id, w.s1.id);
  await w.oak.outbox.pass();
  const [ended] = w.oak.jobs();
  assert.deepEqual([ended.seq, ended.state, ended.outcome.reopened, ended.outcome.check], [job.seq, 'refused', true, undefined]);
  assert.deepEqual(w.sent(RECHECK_PATHS.commit_check_result), []);
  assert.equal(w.stored().commit_check, 'pending');
  stopAll(w);
});

test('an ok verify ends the job an older pending verify of the slice left: it runs no check and sends nothing', async () => {
  const w = world();
  const job = await verifiedPending(w);
  w.tin.parts.service().setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', note: 'one case was missed' });
  const watch = await verifiedOk(w);
  const old = w.oak.jobs().find((row) => row.seq === job.seq);
  assert.deepEqual([old.state, old.outcome.replaced], ['refused', true]);
  assert.equal(watch.outcome.watch.ended, undefined, 'the new watch goes on');
  const checks = w.oak.checks;
  w.results = ['not_on_target'];
  w.clock.now += HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.oak.checks, checks, 'the old job runs no check');
  assert.deepEqual(w.sent(RECHECK_PATHS.commit_check_result), []);
  assert.equal(w.stored().commit_check, 'ok');
  stopAll(w);
});

test('relay_tool: an agent does not reopen a verified slice, on its own relay or the home; its job and watch go on', async () => {
  const w = world();
  const watch = await verifiedOk(w);
  const oak = medlar(w);
  w.results = ['pending'];
  assert.equal((await w.oak.run('update_slice', { relay: 'this', project: 'medlar', slice: 'x1', state: 'verified', commit: COMMIT, check_note: 'ran it' })).status, 200);
  const before = [w.stored(), oak.readProject('medlar', { historyLimit: 0 }).milestones[0].slices[0]];
  for (const [relay, project, slice] of [['tin-test', w.quince.id, 's1'], ['this', 'medlar', 'x1']]) {
    for (const state of ['in_progress', 'implemented']) {
      const answer = await w.oak.run('update_slice', { relay, project, slice, state, note: 'reopen it' });
      assert.equal(answer.body.code, E.ownerOnly, `${relay} ${state}: ${JSON.stringify(answer.body)}`);
    }
  }
  assert.deepEqual([w.stored(), oak.readProject('medlar', { historyLimit: 0 }).milestones[0].slices[0]], before);
  const rows = w.oak.jobs();
  assert.equal(rows.find((row) => row.seq === watch.seq).outcome.watch.ended, undefined);
  assert.equal(rows.at(-1).state, 'queued');
  stopAll(w);
});

test('the owner\'s reopen on the verifier\'s relay ends the slice\'s job and watch; a verify at a new commit runs its own check, and nothing ended fires', async () => {
  const w = world();
  const oak = medlar(w);
  oak.addSlice(owner, 'medlar', { milestone: 'm1', key: 'x2', title: 'Y', state: 'ready' });
  oak.setSliceState(owner, 'medlar', 'x2', { state: 'in_progress' });
  oak.setSliceState(owner, 'medlar', 'x2', { state: 'implemented', commit: COMMIT, branch: 'main' });
  const verify = (slice, commit = COMMIT) => w.oak.run('update_slice', { relay: 'this', project: 'medlar', slice, state: 'verified', commit, check_note: 'ran it' });
  const read = (key) => oak.readProject('medlar', { historyLimit: 0 }).milestones[0].slices.find((row) => row.key === key);
  w.results = ['pending'];
  assert.equal((await verify('x1')).status, 200);
  w.results = ['ok'];
  assert.equal((await verify('x2')).status, 200);
  const [job, watch] = w.oak.jobs();
  assert.deepEqual([job.state, watch.state, !!watch.outcome.watch], ['queued', 'applied', true]);
  const reopen = ownerRoutes(w.oak);
  for (const [key, state] of [['x1', 'in_progress'], ['x2', 'implemented']]) {
    const answer = await reopen(REOPEN, { params: { projectId: 'medlar', sliceId: key }, body: { state, note: 'the check missed a case', version: read(key).version } });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  }
  const ended = w.oak.jobs().slice(0, 2);
  assert.deepEqual([ended[0].state, ended[0].outcome.reopened], ['refused', true]);
  assert.equal(ended[1].outcome.watch.ended, 'reopened');
  // x1 again, at a new commit: its own check runs.
  oak.setSliceState(owner, 'medlar', 'x1', { state: 'implemented', commit: COMMIT_TWO, branch: 'main' });
  const checks = w.oak.checks;
  w.results = ['ok'];
  assert.equal((await verify('x1', COMMIT_TWO)).status, 200);
  assert.deepEqual([w.oak.checks, w.oak.checkArgs.commit], [checks + 1, COMMIT_TWO]);
  const fresh = read('x1');
  assert.deepEqual([fresh.state, fresh.commitCheck, fresh.verified.commit], ['verified', 'ok', COMMIT_TWO]);
  // A day on: only the fresh watch checks; the ended job and watch stay as they were.
  w.clock.now += DAY;
  await w.oak.outbox.pass();
  assert.equal(await driftWatch(w).tick(), 1);
  assert.equal(w.oak.checks, checks + 2);
  assert.equal(w.oak.checkArgs.commit, COMMIT_TWO);
  assert.deepEqual(w.oak.jobs().slice(0, 2), ended);
  assert.deepEqual(w.log, [], 'nothing went to another relay');
  stopAll(w);
});

test('the watch\'s timer: first after 5 minutes, then hourly, unref\'d; stop() clears it', async () => {
  const made = [];
  const cleared = [];
  const watch = createProjectDriftWatch({
    parts: { database: () => null },
    outbox: { available: () => false },
    logger: quiet,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, unrefed: false, unref() { this.unrefed = true; } };
      made.push(timer);
      return timer;
    },
    clearTimer: (timer) => cleared.push(timer),
  });
  watch.start();
  watch.start();
  assert.deepEqual(made.map((timer) => [timer.ms, timer.unrefed]), [[DRIFT_WATCH_FIRST_MS, true]]);
  await made[0].fn();
  assert.deepEqual(made.map((timer) => timer.ms), [DRIFT_WATCH_FIRST_MS, DRIFT_WATCH_TICK_MS]);
  watch.stop();
  assert.deepEqual(cleared, [made[1]]);
  await made[1].fn();
  assert.equal(made.length, 2, 'nothing more after stop');
});

// ─── Real git ────────────────────────────────────────────────────────────────

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'project-recheck-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
const FIXTURE_HOME = path.join(ROOT, 'home');
fs.mkdirSync(FIXTURE_HOME);
fs.writeFileSync(path.join(FIXTURE_HOME, 'gitconfig'), [
  '[user]', '\tname = Dev', '\temail = dev@example.com',
  '[init]', '\tdefaultBranch = main',
  '[core]', '\tautocrlf = false',
  '',
].join('\n'));
const FIXTURE_ENV = {
  PATH: process.env.PATH,
  HOME: FIXTURE_HOME,
  ...(process.env.SystemRoot ? { SYSTEMROOT: process.env.SystemRoot } : {}),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(FIXTURE_HOME, 'gitconfig'),
};
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  env: FIXTURE_ENV, encoding: 'utf8', windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const fileUrl = (file) => `file://${file.replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`;

test('real git: pending while the checkout has not fetched the branch; after a fetch the next pass delivers ok', async () => {
  const bare = path.join(ROOT, 'remote.git');
  const other = path.join(ROOT, 'other');
  const work = path.join(ROOT, 'work');
  git(ROOT, 'init', '-q', '--bare', bare);
  git(ROOT, 'clone', '-q', bare, other);
  git(other, 'commit', '--allow-empty', '-q', '-m', 'first');
  const commit = git(other, 'rev-parse', 'HEAD');
  git(other, 'push', '-q', 'origin', 'main');
  // The verifier's checkout has the commit, but no remote-tracking branch yet.
  // (Fetched by path, before the remote exists: no tracking ref is updated.)
  git(ROOT, 'init', '-q', work);
  git(work, 'fetch', '-q', bare, 'main:refs/heads/incoming');
  git(work, 'remote', 'add', 'origin', bare);

  const repo = { url: fileUrl(bare), branch: 'main' };
  const w = world({ realChecker: true, repo, commit, workspace: work });
  const answer = await w.verify();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.stored().commit_check, 'pending');
  const [job] = w.oak.jobs();
  assert.equal(job.body.commit, commit);
  w.clock.now += HOUR;
  await w.oak.outbox.pass();
  assert.equal(w.oak.jobs()[0].outcome.check.result, 'pending');
  assert.equal(w.oak.jobs()[0].outcome.check.reason, 'ref_missing');

  git(work, 'fetch', '-q', 'origin');
  w.clock.now += HOUR;
  await w.oak.outbox.pass();
  const [done] = w.oak.jobs();
  assert.equal(done.state, 'applied', JSON.stringify(done.outcome));
  assert.equal(w.stored().commit_check, 'ok');
  const everything = JSON.stringify([w.oak.jobs(), w.log, w.tin.db.prepare('SELECT * FROM project_slices').all()]);
  for (const form of [work, work.replace(/\\/g, '/')]) assert.equal(everything.includes(form), false, form);
});

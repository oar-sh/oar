import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { migrateBrowserSessions } from '../migrations/0041-browser-sessions.mjs';
import { createBrowserSessionService, createSignInCodes } from '../services/browser-session-service.mjs';
import { createOwnerSecretStore } from '../services/owner-secret-store.mjs';
import { createAuthFailureLockout, createRelayAuth } from '../services/relay-auth.mjs';
import { createLocalRequestCheck } from '../services/request-boundary.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { RELAY_EVENT_PROJECT_VERIFICATION_TYPE, formatRelayEventLine } from '../../shared/relay-events.mjs';
import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { PROJECT_ERRORS as E, PROJECT_LIMITS } from '../services/project-service.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { createRelayEventService } from '../services/relay-event-service.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// The owner's "Mark verified…" of a slice: POST
// /api/projects/:projectId/slices/:sliceId/verify.

const SELF = 'instance-bench';
const AT = '2026-12-01T08:00:00.000Z';
const COMMIT = 'c'.repeat(40);
const OTHER = 'e'.repeat(40);
const NOTE = 'Tried the import by hand; the last row is there.';
const REPO = { url: 'https://example.com/acme/walnut.git', branch: 'main' };
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const PAGE = '/api/projects/:projectId';
const VERIFY = '/api/projects/:projectId/slices/:sliceId/verify';
const maker = { kind: 'agent', relayId: SELF, conversationId: 'c-maker', lineage: [] };

// walnut: m1 with s1 implemented at COMMIT by c-maker (a session here), s2
// in progress, s3 ready and s4 planned. `repo`: the project has one.
// `check(input)`: this relay's commit check answer. `http`: the routes go
// on that express app behind its `auth` instead of the bench's handler map.
function boot({ repo = false, check = null, http: served = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const relayEvents = createRelayEventService({
    db,
    stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
    relayName: () => 'bench-relay',
    now: () => Date.parse(AT),
    setTimer: () => null,
    clearTimer() {},
    logger: quiet,
  });
  const parts = createProjectParts({ db, selfRelayId: () => SELF, relayEvents, logger: quiet });
  const checks = [];
  parts.verifier = () => ({
    async checkForVerify(input) {
      checks.push(input);
      const out = check ? check(input) : { result: 'ok' };
      return { remote: 'origin', ref: 'refs/remotes/origin/main', commit: input.commit, checkedAt: AT, relayId: SELF, ...out };
    },
  });
  for (const id of ['c-maker', 'c-check']) {
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, id, AT, AT);
  }
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut', goal: 'A quiet garden', ...(repo ? { repo: REPO } : {}) });
  service.addMilestone(owner, 'walnut', { key: 'm1', title: 'Beds' });
  for (const [key, title] of [['s1', 'Soil'], ['s2', 'Seeds'], ['s3', 'Water'], ['s4', 'Fence']]) service.addSlice(owner, 'walnut', { milestone: 'm1', key, title });
  service.updateProject(owner, 'walnut', { state: 'active' });
  service.setSliceState(maker, 'walnut', 's1', { state: 'in_progress' });
  service.setSliceState(maker, 'walnut', 's1', { state: 'implemented', commit: COMMIT });
  service.setSliceState(owner, 'walnut', 's2', { state: 'in_progress' });
  service.setSliceState(owner, 'walnut', 's3', { state: 'ready' });
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  registerProjectRoutes(served?.app || app, {
    auth: served?.auth || ((_req, _res, next) => next()),
    db,
    parts,
    conversationGroups: null,
    remoteRelayRegistry: { selfName: () => 'bench-relay', list: () => [PAIRED] },
    remoteRelayClient: { async request() { throw new Error('no paired relay in this test'); } },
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
  const read = () => service.readProject('walnut', { historyLimit: 0 });
  const slice = (key) => read().milestones[0].slices.find((row) => row.key === key);
  const verify = (body, { key = 's1', ...options } = {}) => call('POST', VERIFY, { params: { projectId: 'walnut', sliceId: key }, body: { version: slice(key)?.version, ...body }, ...options });
  const rows = () => db.prepare('SELECT * FROM project_slices ORDER BY key').all();
  const historyCount = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  const lastHistory = () => service.readHistory('walnut', { limit: 1 }).entries.at(-1);
  const told = () => db.prepare('SELECT watcher_conversation_id AS to_id, payload_json FROM relay_events WHERE type = ? ORDER BY id').all(RELAY_EVENT_PROJECT_VERIFICATION_TYPE);
  return { db, parts, service, call, read, slice, verify, rows, historyCount, lastHistory, told, checks };
}

const snapshot = (fx) => ({ rows: fx.rows(), history: fx.historyCount() });
function unchanged(fx, before) {
  assert.deepEqual(fx.rows(), before.rows);
  assert.equal(fx.historyCount(), before.history);
}

test('Mark verified on a project without a repo: verified by the owner with the note; history and the page say so; the implementer is told', async () => {
  const fx = boot();
  const before = fx.slice('s1');
  const answer = await fx.verify({ note: NOTE });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.ok, answer.body.state, answer.body.version, answer.body.commitCheck], [true, 'verified', before.version + 1, 'none']);
  assert.deepEqual(fx.checks, [], 'no repo, no commit check');
  const after = fx.slice('s1');
  assert.equal(after.state, 'verified');
  assert.deepEqual([after.verified.by.kind, after.verified.byOwner, after.verified.note, after.verified.commit], ['person', true, NOTE, COMMIT]);
  const row = fx.lastHistory();
  assert.deepEqual([row.action, row.actor.kind, row.before.state, row.after.state, row.after.byOwner, row.after.note], ['slice.state', 'person', 'implemented', 'verified', true, NOTE]);
  const page = (await fx.call('GET', PAGE, { params: { projectId: 'walnut' } })).body;
  const line = page.history.entries.at(-1);
  assert.deepEqual([line.who, line.after.state, line.after.byOwner, line.after.note], ['owner', 'verified', true, NOTE]);
  // The implementer's session: one project_verification event, by the owner, by hand.
  const events = fx.told();
  assert.deepEqual(events.map((event) => event.to_id), ['c-maker']);
  const detail = JSON.parse(events[0].payload_json).detail;
  assert.deepEqual([detail.byHand, detail.decision, detail.state, detail.ownerNote, detail.roles], [true, 'verify', 'verified', NOTE, ['implemented', 'claimed']]);
  assert.match(formatRelayEventLine(JSON.parse(events[0].payload_json)), /the owner marked slice "s1" \(slc_[^)]+\) of project "walnut" \(prj_[^)]+\) verified by hand \(this session implemented it and held its claim\)/);
  assert.deepEqual(answer.body.told.map((entry) => [entry.relay, entry.conversationId, entry.outcome]), [['this', 'c-maker', 'told']]);
});

test('the note is optional, and longer than 4,000 characters PROJECT_TOO_LONG', async () => {
  assert.equal(PROJECT_LIMITS.checkNote, 4000);
  const fx = boot();
  const before = snapshot(fx);
  const long = await fx.verify({ note: 'n'.repeat(4001) });
  assert.equal(long.status, 400);
  assert.equal(long.body.code, E.tooLong);
  unchanged(fx, before);
  const plain = await fx.verify({});
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(fx.slice('s1').verified.note, '');
  assert.equal('note' in fx.lastHistory().after, false);
});

test('from in_progress and ready as well; planned, verified and dropped are refused PROJECT_TRANSITION', async () => {
  const fx = boot();
  for (const key of ['s2', 's3']) {
    const answer = await fx.verify({ note: NOTE }, { key });
    assert.equal(answer.status, 200, `${key}: ${JSON.stringify(answer.body)}`);
    assert.equal(fx.slice(key).state, 'verified');
  }
  for (const key of ['s4', 's2']) {
    const before = snapshot(fx);
    const answer = await fx.verify({ note: NOTE }, { key });
    assert.equal(answer.status, 409, key);
    assert.equal(answer.body.code, E.transition);
    unchanged(fx, before);
  }
});

test('a stale version is PROJECT_CONFLICT; a force that is no boolean PROJECT_INVALID; nothing changes', async () => {
  const fx = boot();
  const before = snapshot(fx);
  const stale = await fx.verify({ version: fx.slice('s1').version - 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, E.conflict);
  const bad = await fx.verify({ force: 'yes' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, E.invalid);
  unchanged(fx, before);
});

test('with a repo: the commit check runs for the implemented commit in the implementer\'s checkout; ok is stored', async () => {
  const fx = boot({ repo: true });
  const answer = await fx.verify({ note: NOTE });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(fx.checks.map((input) => [input.conversationId, input.commit]), [['c-maker', COMMIT]]);
  assert.equal(answer.body.commitCheck, 'ok');
  const after = fx.slice('s1');
  assert.deepEqual([after.commitCheck, after.verified.check.result, after.verified.overridden ?? false], ['ok', 'ok', false]);
});

test('with a repo: another commit the owner names is the one checked and stored', async () => {
  const fx = boot({ repo: true });
  const answer = await fx.verify({ commit: OTHER });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(fx.checks.map((input) => input.commit), [OTHER]);
  assert.equal(fx.slice('s1').verified.commit, OTHER);
});

test('with a repo: pending is stored as an agent\'s verify stores it', async () => {
  const fx = boot({ repo: true, check: () => ({ result: 'pending', reason: 'no_checkout', ref: undefined }) });
  const answer = await fx.verify({});
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.commitCheck, fx.slice('s1').commitCheck], ['pending', 'pending']);
});

for (const result of ['missing', 'not_on_target']) {
  test(`with a repo: ${result} is refused PROJECT_COMMIT_CHECK_FAILED; "verify anyway" (force) stores it overridden, and history says so`, async () => {
    const fx = boot({ repo: true, check: () => ({ result }) });
    const before = snapshot(fx);
    const refused = await fx.verify({ note: NOTE });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, E.commitCheckFailed);
    assert.equal(refused.body.details.check.result, result);
    unchanged(fx, before);
    assert.deepEqual(fx.told(), []);
    const anyway = await fx.verify({ note: NOTE, force: true });
    assert.equal(anyway.status, 200, JSON.stringify(anyway.body));
    assert.deepEqual([anyway.body.overridden, anyway.body.commitCheck], [true, result]);
    const after = fx.slice('s1');
    assert.deepEqual([after.state, after.commitCheck, after.verified.overridden, after.verified.check.result], ['verified', result, true, result]);
    const row = fx.lastHistory();
    assert.deepEqual([row.after.byOwner, row.after.checkOverridden], [true, result]);
    const page = (await fx.call('GET', PAGE, { params: { projectId: 'walnut' } })).body;
    assert.equal(page.history.entries.at(-1).after.checkOverridden, result);
    const event = JSON.parse(fx.told()[0].payload_json);
    assert.equal(event.detail.overridden, result);
    assert.match(formatRelayEventLine(event), new RegExp(`The commit check answered ${result}; the owner verified it anyway\\.`));
  });
}

test('force never stands in for a check: with an ok check it changes nothing about it', async () => {
  const fx = boot({ repo: true });
  const answer = await fx.verify({ force: true });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal('overridden' in answer.body, false);
  assert.equal(fx.slice('s1').verified.overridden, undefined);
  assert.equal('checkOverridden' in fx.lastHistory().after, false);
});

test('an "owner verifies" card waiting on the slice is answered verified by the same step', async () => {
  const fx = boot();
  fx.service.editSlice(owner, 'walnut', 's1', { ownerVerifies: true });
  const asked = fx.service.setSliceState({ kind: 'agent', relayId: SELF, conversationId: 'c-check', lineage: [] }, 'walnut', 's1', { state: 'verified', checkNote: 'ran it' });
  assert.ok(asked.verificationId);
  const projectId = fx.read().project.id;
  assert.equal(fx.service.pendingVerifications(projectId).verifications.length, 1);
  const answer = await fx.verify({ note: NOTE });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.verificationId, asked.verificationId);
  assert.deepEqual(fx.service.pendingVerifications(projectId).verifications, []);
  const card = fx.db.prepare('SELECT state FROM project_verifications WHERE id = ?').get(asked.verificationId);
  assert.equal(card.state, 'verified');
  const after = fx.slice('s1');
  assert.deepEqual([after.state, after.verified.byOwner, after.verified.proposedBy.conversationId], ['verified', true, 'c-check']);
  assert.deepEqual(fx.told().map((event) => event.to_id).sort(), ['c-check', 'c-maker']);
});

test('a slice whose dependencies are not verified is verified, with the verified_before_dependency note', async () => {
  const fx = boot();
  fx.service.editSlice(owner, 'walnut', 's1', { dependsOn: ['s4'] });
  const answer = await fx.verify({});
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(fx.slice('s1').state, 'verified');
  assert.match(answer.body.note, /verified_before_dependency/);
});

test('the agents\' rule that the implementer does not verify is not the owner\'s', async () => {
  const fx = boot();
  assert.throws(() => fx.service.setSliceState(maker, 'walnut', 's1', { state: 'verified', checkNote: 'mine' }), (error) => error.code === E.sameSession);
  const answer = await fx.verify({});
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
});

// Each refusal on its own: 403, and the slice stays as it was.
async function refused(options) {
  const fx = boot();
  const before = snapshot(fx);
  const answer = await fx.verify({ note: NOTE, force: true }, options);
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.forbidden);
  unchanged(fx, before);
  assert.deepEqual(fx.checks, []);
}

test('refused: a paired relay with its own key', async () => {
  await refused({ principal: peerPrincipal(PAIRED) });
});

test('refused: an agent session\'s token', async () => {
  await refused({ principal: agentPrincipal('c-check') });
});

test('refused: a CLI token', async () => {
  await refused({ principal: CLI_AGENT_PRINCIPAL });
});

test('refused: another relay that sends this relay\'s owner token', async () => {
  await refused({ headers: { 'x-oar-remote-origin': PAIRED.relayId } });
});

// The route behind the relay's own `auth` and route policy, over HTTP, with
// real credentials made at run time (never printed): a pipeline step's token
// and a session worker's agent token are refused 403; the owner's passes.
async function served(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-owner-verify-'));
  let server = null;
  try {
    const store = createOwnerSecretStore({ dataDir: path.join(dir, 'data'), logger: quiet });
    store.bootstrap({ config: { authToken: 'owner-bench-token', port: 3333 }, configPath: path.join(dir, 'config.json') });
    const sessionsDb = new Database(':memory:');
    migrateBrowserSessions(sessionsDb);
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use(express.json());
    const relayAuth = createRelayAuth({
      app,
      verifyOwnerToken: (value) => store.verifyOwnerToken(value),
      verifyAgentToken: (value) => store.verifyAgentToken(value),
      verifyStepToken: (value) => store.verifyStepToken(value),
      browserSessions: createBrowserSessionService({ db: sessionsDb, logger: quiet }),
      signInCodes: createSignInCodes(),
      cookieName: 'copilot_auth',
      parseCookies: () => ({}),
      appendSetCookie() {},
      localRequestCheck: createLocalRequestCheck(),
      lockout: createAuthFailureLockout(),
      logger: quiet,
    });
    const fx = boot({ http: { app, auth: relayAuth.auth } });
    server = http.createServer(app);
    const port = await listenOnFetchablePort(server, '127.0.0.1');
    const post = async (token, key = 's1') => {
      const answer = await fetch(`http://127.0.0.1:${port}/api/projects/walnut/slices/${key}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ note: NOTE, force: true, version: fx.slice(key).version }),
      });
      return { status: answer.status, body: await answer.json() };
    };
    await run({ fx, store, post });
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('over HTTP: a step token and a worker\'s agent token are refused 403 on the verify route; the slice stays as it was', async () => {
  await served(async ({ fx, store, post }) => {
    const before = snapshot(fx);
    const tokens = [
      ['a pipeline step\'s token', store.mintStepToken('c-check')],
      ['a session worker\'s agent token', store.mintAgentToken({ kind: 's', subject: 'c-maker' })],
    ];
    for (const [who, token] of tokens) {
      const answer = await post(token);
      assert.equal(answer.status, 403, `${who}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.code, AUTH_ERROR_CODES.personRequired, who);
      unchanged(fx, before);
      assert.deepEqual(fx.checks, [], who);
      assert.deepEqual(fx.told(), [], who);
    }
    // The same request with the owner's token is the owner's verify.
    const owned = await post('owner-bench-token');
    assert.equal(owned.status, 200, JSON.stringify(owned.body));
    assert.equal(fx.slice('s1').state, 'verified');
  });
});

// The commit as typed: a full id, padded or in capitals, is trimmed and
// lowercased before its check runs; anything else is refused before one runs.
test('with a repo: an uppercase commit id is checked and stored lowercased', async () => {
  const fx = boot({ repo: true });
  const answer = await fx.verify({ commit: OTHER.toUpperCase() });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(fx.checks.map((input) => input.commit), [OTHER]);
  const after = fx.slice('s1');
  assert.deepEqual([after.verified.commit, after.verified.check.commit, after.commitCheck], [OTHER, OTHER, 'ok']);
});

test('with a repo: a commit id padded with blanks (and in mixed case) is trimmed and lowercased', async () => {
  const fx = boot({ repo: true });
  const typed = `  ${OTHER.slice(0, 20).toUpperCase()}${OTHER.slice(20)}\n\t`;
  const answer = await fx.verify({ commit: typed });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(fx.checks.map((input) => input.commit), [OTHER]);
  assert.equal(fx.slice('s1').verified.commit, OTHER);
});

test('a commit that is still no full id is refused PROJECT_INVALID with a clear message, before any check runs', async () => {
  const fx = boot({ repo: true });
  const cases = [
    ['a short hash', 'ABC1234', /full commit id \(40 or 64 hex characters\)/],
    ['one character short', 'E'.repeat(39), /full commit id \(40 or 64 hex characters\)/],
    ['not hex', ` ${'g'.repeat(40)} `, /full commit id \(40 or 64 hex characters\)/],
    ['a short hash padded with zeros', `${'ABCDEF1234'.repeat(2)}${'0'.repeat(20)}`, /padded with zeros/],
  ];
  for (const [what, commit, message] of cases) {
    const before = snapshot(fx);
    const answer = await fx.verify({ commit });
    assert.equal(answer.status, 400, `${what}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, E.invalid, what);
    assert.match(answer.body.error, message, what);
    unchanged(fx, before);
  }
  assert.deepEqual(fx.checks, [], 'no check ran on a commit that is no full id');
});

test('the service: an agent or a paired relay does not verify by hand (PROJECT_OWNER_ONLY)', () => {
  const fx = boot();
  const before = snapshot(fx);
  for (const actor of [{ kind: 'agent', relayId: SELF, conversationId: 'c-check', lineage: [] }, { kind: 'peer', relayId: PAIRED.relayId }]) {
    assert.throws(() => fx.service.verifyByOwner(actor, 'walnut', 's1', { note: NOTE, force: true }, { version: fx.slice('s1').version }), (error) => error.code === E.ownerOnly, JSON.stringify(actor));
  }
  unchanged(fx, before);
});

test('the paired relay\'s owner: the op runs as the person via that relay, with its write id; a resend replays', async () => {
  const fx = boot({ repo: true });
  const ops = fx.parts.ownerOps();
  const actor = { kind: 'person', viaRelayId: PAIRED.relayId, relayName: PAIRED.name };
  const body = { note: NOTE, version: fx.slice('s1').version };
  const first = await ops.run('slice.verify', actor, 'walnut', { sliceId: 's1' }, body, { writeId: `${PAIRED.relayId}:owner:w-1` });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(fx.slice('s1').state, 'verified');
  const row = fx.lastHistory();
  assert.deepEqual([row.actor.kind, row.actor.via, row.after.byOwner], ['person', PAIRED.relayId, true]);
  const again = await ops.run('slice.verify', actor, 'walnut', { sliceId: 's1' }, body, { writeId: `${PAIRED.relayId}:owner:w-1` });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.replayed, true);
  assert.equal(fx.checks.length, 1, 'a replay checks nothing again');
});

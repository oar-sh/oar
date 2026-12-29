// The maintenance hold's two routes (relay-maintenance-hold-routes.mjs): who
// may release the hold, and who may ask for the reboot with which hold_id.
// Real express; the hold has a fake clock and an injected reboot runner, so
// no test here runs a system command or ends a runtime.
import test from 'node:test';
import assert from 'node:assert/strict';

import http from 'node:http';
import express from 'express';

import { tagPrincipal } from '../services/relay-principal.mjs';
import { MAINTENANCE_HOLD_CODES, createRelayMaintenanceHold } from '../services/relay-maintenance-hold.mjs';
import { RELAY_ROUTE_POLICY, ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { MAINTENANCE_HOLD_REBOOT_PATH, MAINTENANCE_HOLD_RELEASE_PATH, registerRelayMaintenanceHoldRoutes } from './relay-maintenance-hold-routes.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

const START = Date.parse('2030-01-01T02:00:00.000Z');
const MIN = 60_000;
const QUIET = { warn() {}, log() {} };
// The principals a request can come as: the person, the oar command, a session's
// agent (one of the holder run's steps, or another session), a pipeline step's
// own token, a paired relay.
const PRINCIPALS = {
  owner: { kind: 'owner' },
  cli: { kind: 'agent', agentKind: 'c' },
  'agent-of-run': { kind: 'agent', agentKind: 's', conversationId: 'conv-fixture-step' },
  'agent-other': { kind: 'agent', agentKind: 's', conversationId: 'conv-fixture-other' },
  step: { kind: 'step' },
  peer: { kind: 'peer', relayId: 'relay-b' },
};

async function setup(t, { platform = 'linux', runReboot = null } = {}) {
  let now = START;
  const pending = new Map();
  let seq = 0;
  const calls = { reboot: 0, shutdown: [] };
  const hold = createRelayMaintenanceHold({
    clock: () => now,
    timers: { setTimeout(fn, ms) { seq += 1; pending.set(seq, { fn, at: now + ms }); return seq; }, clearTimeout(id) { pending.delete(id); } },
    platform,
    logger: QUIET,
    runReboot: runReboot || (async () => { calls.reboot += 1; return { ok: true }; }),
  });
  hold.setShutdown((reason) => { calls.shutdown.push(reason); });
  const app = express();
  app.use(express.json());
  const auth = (req, res, next) => {
    const principal = PRINCIPALS[String(req.headers['x-test-principal'] || '')];
    if (!principal) return res.status(401).json({ error: 'unauthorized' });
    tagPrincipal(req, principal);
    next();
  };
  registerRelayMaintenanceHoldRoutes(app, {
    auth,
    hold,
    runsOfSession: (conversationId) => (conversationId === 'conv-fixture-step' ? ['run_fixture_a'] : conversationId === 'conv-fixture-other' ? ['run_fixture_b'] : []),
  });
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, principal, body, headers = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Test-Principal': principal, ...headers },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return {
    hold, calls, call,
    release: (principal, body) => call(MAINTENANCE_HOLD_RELEASE_PATH, principal, body),
    reboot: (principal, body) => call(MAINTENANCE_HOLD_REBOOT_PATH, principal, body),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    /** A hold of run_fixture_a that reached idle; its id. */
    idleHold(runId = 'run_fixture_a') {
      const begun = hold.begin({ runId, stepId: 'stp_fixture_gate', pipeline: 'night-maintenance', seq: 7, waitMs: 30 * MIN });
      assert.equal(begun.ok, true);
      assert.equal(hold.markIdle(begun.holdId, 10 * MIN), true);
      return begun.holdId;
    },
  };
}

test('the route policy: an agent token reaches both routes, a paired relay neither', () => {
  for (const path of [MAINTENANCE_HOLD_RELEASE_PATH, MAINTENANCE_HOLD_REBOOT_PATH]) {
    // An agent token passes to the route's own check (above: which agent, with which hold); a paired relay is refused before the route.
    assert.deepEqual(routePolicyFor('POST', path), { agent: ROUTE_ACCESS.row, peer: ROUTE_ACCESS.deny, listed: true }, path);
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) assert.equal(routePolicyFor(method, path).listed, false, `${method} ${path}`);
  }
});

test('release: the person and the oar command release at once; without a hold the answer says so', async (t) => {
  const h = await setup(t);
  assert.deepEqual((await h.release('owner')).body, { ok: true, released: false, hold: null });
  h.idleHold();
  assert.deepEqual(await h.release('owner'), { status: 200, body: { ok: true, released: true, hold: null } });
  assert.equal(h.hold.isHeld(), false);
  h.hold.begin({ runId: 'run_fixture_a', pipeline: 'night-maintenance', waitMs: MIN });
  assert.equal((await h.release('cli')).body.released, true, 'a waiting hold too');
  assert.equal(h.hold.isHeld(), false);
});

test('release: no session agent, step token or paired relay can release, also not the holder run\'s own step session', async (t) => {
  const h = await setup(t);
  h.idleHold();
  for (const principal of ['agent-of-run', 'agent-other', 'step', 'peer']) {
    const answer = await h.release(principal);
    assert.equal(answer.status, 403, principal);
    assert.equal(h.hold.isHeld(), true, principal);
  }
  assert.equal((await h.release('none')).status, 401);
  // And nothing an agent did stands in the owner's way.
  assert.equal((await h.release('owner')).body.released, true);
});

test('reboot: refused without a hold, without the id, with a wrong id, before idle and after the lease', async (t) => {
  const h = await setup(t);
  for (const body of [{}, { hold_id: 'mh_0000' }, { hold_id: 7 }, { hold_id: '' }]) {
    const answer = await h.reboot('owner', body);
    assert.deepEqual([answer.status, answer.body.code], [409, MAINTENANCE_HOLD_CODES.none], JSON.stringify(body));
  }
  const begun = h.hold.begin({ runId: 'run_fixture_a', pipeline: 'night-maintenance', waitMs: 30 * MIN });
  const early = await h.reboot('owner', { hold_id: begun.holdId });
  assert.deepEqual([early.status, early.body.code], [409, MAINTENANCE_HOLD_CODES.notIdle]);
  assert.equal(h.hold.markIdle(begun.holdId, 10 * MIN), true);
  assert.equal((await h.reboot('owner', { hold_id: 'mh_0000' })).status, 409);
  assert.equal((await h.reboot('owner', {})).status, 409);
  h.advance(10 * MIN);
  const late = await h.reboot('owner', { hold_id: begun.holdId });
  assert.deepEqual([late.status, late.body.code], [409, MAINTENANCE_HOLD_CODES.none], 'the lease ran out');
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });
});

test('reboot: a dry run answers the command and calls nothing; dry_run takes only true or false', async (t) => {
  const h = await setup(t);
  const holdId = h.idleHold();
  for (const dry of ['true', 'false', 1, 0, null, 'yes', {}]) {
    const answer = await h.reboot('owner', { hold_id: holdId, dry_run: dry });
    assert.deepEqual([answer.status, answer.body.code], [400, 'INVALID_INPUT'], JSON.stringify(dry));
  }
  assert.deepEqual(await h.reboot('owner', { hold_id: holdId, dry_run: true }), { status: 200, body: { ok: true, dryRun: true, command: 'systemctl reboot' } });
  assert.deepEqual(await h.reboot('cli', { hold_id: holdId, dry_run: true }), { status: 200, body: { ok: true, dryRun: true, command: 'systemctl reboot' } });
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] }, 'no system call, no exit');
  assert.equal(h.hold.state().phase, 'idle', 'the hold stands as it was');
});

test('reboot: a session agent only with the live hold of the run its session is a step of', async (t) => {
  const h = await setup(t);
  const holdId = h.idleHold('run_fixture_a');
  // Another session, with the right id: the hold is not its run's.
  const other = await h.reboot('agent-other', { hold_id: holdId, dry_run: true });
  assert.deepEqual([other.status, other.body.code], [409, MAINTENANCE_HOLD_CODES.none]);
  const wrong = await h.reboot('agent-of-run', { hold_id: 'mh_0000', dry_run: true });
  assert.deepEqual([wrong.status, wrong.body.code], [409, MAINTENANCE_HOLD_CODES.none]);
  assert.equal((await h.reboot('agent-of-run', { hold_id: holdId, dry_run: true })).status, 200);
  h.advance(10 * MIN);
  assert.equal((await h.reboot('agent-of-run', { hold_id: holdId, dry_run: true })).status, 409, 'the lease ran out');
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });
});

test('reboot: a paired relay, a step token and a relayed request are refused even with the live hold_id', async (t) => {
  const h = await setup(t);
  const holdId = h.idleHold();
  for (const principal of ['peer', 'step']) {
    for (const dry of [true, false]) {
      const answer = await h.reboot(principal, { hold_id: holdId, dry_run: dry });
      assert.equal(answer.status, 403, principal);
    }
  }
  assert.equal((await h.reboot('none', { hold_id: holdId })).status, 401);
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });
  assert.equal(h.hold.state().phase, 'idle');
});

test('reboot: the real call ends the runtime as host-reboot and starts the injected runner once', async (t) => {
  const h = await setup(t);
  const holdId = h.idleHold();
  assert.deepEqual(await h.reboot('owner', { hold_id: holdId }), { status: 200, body: { ok: true, dryRun: false, command: 'systemctl reboot' } });
  assert.deepEqual(h.calls, { reboot: 1, shutdown: ['host-reboot'] });
  assert.equal(h.hold.state().phase, 'rebooting');
});

test('reboot: a failure releases the hold and says so (not Linux: 501; the command did not start: 500)', async (t) => {
  const windows = await setup(t, { platform: 'win32' });
  const first = await windows.reboot('owner', { hold_id: windows.idleHold() });
  assert.deepEqual([first.status, first.body.code], [501, MAINTENANCE_HOLD_CODES.unsupported]);
  assert.match(first.body.error, /The hold was released\.$/);
  assert.equal(windows.hold.isHeld(), false);
  assert.deepEqual(windows.calls, { reboot: 0, shutdown: [] });

  const failing = await setup(t, { runReboot: async () => ({ ok: false, message: 'not permitted' }) });
  const second = await failing.reboot('owner', { hold_id: failing.idleHold() });
  assert.deepEqual([second.status, second.body.code], [500, MAINTENANCE_HOLD_CODES.failed]);
  assert.equal(failing.hold.isHeld(), false);
});

test('no route starts a hold or makes one last longer', () => {
  const keys = [...RELAY_ROUTE_POLICY.keys()].filter((key) => key.includes('maintenance-hold'));
  assert.deepEqual(keys.sort(), [`POST ${MAINTENANCE_HOLD_REBOOT_PATH}`, `POST ${MAINTENANCE_HOLD_RELEASE_PATH}`].sort());
});

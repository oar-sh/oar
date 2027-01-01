import test from 'node:test';
import assert from 'node:assert/strict';

import { REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PROJECT_PEER_PATHS as PATHS } from '../../shared/remote-relay-contract.mjs';
import { schemaDatabase } from './schema-template-test-harness.mjs';
import { RemoteRelayError } from './remote-relay-client.mjs';
import { PROJECTS_WITH_OWNER_PAGE } from './project-remote.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import {
  PROJECT_OWNER_PAGE_TIMEOUT_MS,
  PROJECT_OWNER_SLOW_OP_TIMEOUT_MS,
  PROJECT_OWNER_WRITE_TIMEOUT_MS,
  createProjectRemotePage,
} from './project-remote-page.mjs';

// A paired relay's project page, opened here: the home is found and its
// level checked, its answer passed on with this relay's own part fresh, a
// write sent once more under the same id when no answer came.

const SELF = 'instance-bench';
const HOME = 'instance-lab';
const AT = '2026-12-01T08:00:00.000Z';
const quiet = { log() {}, warn() {} };
const LAB = { id: 'r-lab', relayId: HOME, name: 'lab-relay', url: 'https://relay-b.example.test', lastSeenAt: AT, projectsLevel: PROJECTS_WITH_OWNER_PAGE };
const FAR = { id: 'r-far', relayId: 'instance-far', name: 'far-relay', url: 'https://relay-c.example.test' };

const PAGE = {
  project: { id: 'prj_walnut', key: 'walnut', name: 'Walnut' },
  milestones: [{ id: 'mil_1', key: 'm1', slices: [{ id: 'slc_soil', key: 's1' }, { id: 'slc_seed', key: 's2' }] }],
  home: { self: true, name: 'lab-relay' },
  now: AT,
  remoteAllowed: { ops: ['slice.reopen'] },
  activity: [
    { id: 'self', self: false, home: true, sessions: [{ id: 'c-home' }] },
    { relayId: SELF, viewer: true, seenAt: AT, sessions: [{ id: 'c-stale' }] },
    { relayId: 'instance-far', name: 'far-relay', sessions: 1, cards: 0 },
  ],
};

function offlineError(detail) {
  return new RemoteRelayError(CODES.offline, 'no answer', { detail });
}

function answered(status, body = null, code = `REMOTE_HTTP_${status}`) {
  return new RemoteRelayError(code, body?.error || `HTTP ${status}`, { status, remoteBody: body, remoteError: body?.error || null });
}

function boot({ entries = [LAB, FAR], answers = [], identity = null, db = null } = {}) {
  const calls = [];
  const queue = [...answers];
  const client = {
    async request(entry, method, path, options = {}) {
      calls.push({ relay: entry.id, method, path, body: options.body, hops: options.hops, timeoutMs: options.timeoutMs });
      if (path === '/api/relay/identity') {
        if (identity instanceof Error) throw identity;
        return identity;
      }
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(options) : next;
    },
  };
  const parts = {
    selfRelayId: () => SELF,
    database: () => db,
    filings: () => ({
      ofProject: (args) => {
        calls.push({ filings: args });
        return {
          sessions: [{ id: 'c-mine', title: 'Digging the soil, a long title kept whole here', sliceId: 'slc_soil', working: true, lastActivityAt: AT }],
          cards: [{ kind: 'ask', id: 'ask-1', status: 'pending', sliceId: 'slc_seed', title: 'Which seed?', filedAt: AT }],
        };
      },
    }),
    usage: () => ({
      peerAnswer: (args) => ({ part: args }),
      partTotals: (part) => ({ turns: 3, of: part.part.homeRelayId }),
    }),
  };
  let minted = 0;
  const page = createProjectRemotePage({
    parts,
    registry: { list: async () => entries },
    client,
    selfName: () => 'bench-relay',
    randomUUID: () => `write-${++minted}`,
    logger: quiet,
  });
  return { page, calls };
}

test('the page: the home\'s answer, this relay\'s own part fresh in place of the one the home kept', async () => {
  const fx = boot({ answers: [{ ok: true, relay: 'lab-relay', projectId: 'prj_walnut', page: PAGE }] });
  const { status, body } = await fx.page.read(HOME, 'walnut');
  assert.equal(status, 200, JSON.stringify(body));
  const sent = fx.calls.find((row) => row.path === PATHS.owner_page);
  assert.deepEqual(sent, { relay: 'r-lab', method: 'POST', path: PATHS.owner_page, body: { args: { projectId: 'walnut' } }, hops: 1, timeoutMs: PROJECT_OWNER_PAGE_TIMEOUT_MS });
  assert.ok(!fx.calls.some((row) => row.path === '/api/relay/identity'), 'a stored level 4 asks no identity');
  assert.deepEqual(fx.calls.find((row) => row.filings).filings, { homeRelayId: HOME, projectId: 'prj_walnut', withActivity: true });
  assert.equal(body.homeRelayId, HOME);
  assert.deepEqual(body.home, { self: false, name: 'lab-relay', relayId: HOME, url: LAB.url });
  assert.deepEqual(body.remoteAllowed, { ops: ['slice.reopen'] });
  const [own, ...rest] = body.activity;
  assert.deepEqual(
    { ...own, sessions: own.sessions.map((row) => [row.id, row.title, row.sliceKey]), cards: own.cards.map((row) => [row.id, row.title, row.sliceKey]) },
    {
      id: 'self', self: true, relayId: SELF, name: 'bench-relay', reachable: true,
      sessions: [['c-mine', 'Digging the soil, a long title kept whole here', 's1']],
      cards: [['ask-1', 'Which seed?', 's2']],
      usage: { turns: 3, of: HOME },
    },
  );
  assert.deepEqual(rest.map((item) => item.relayId || item.id), ['self', 'instance-far'], 'the home\'s copy of this relay\'s part is left out');
  assert.ok(!JSON.stringify(body).includes('c-stale'));
});

test('the page lists this relay\'s usage booked under a link toward the home it has not checked, next to the home\'s warnings; none once the link is checked', async () => {
  const db = schemaDatabase();
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, project_ref_json) VALUES ('c-mine', 'm', ?, ?, ?)`)
    .run(AT, AT, JSON.stringify({ homeRelayId: HOME, projectId: 'prj_walnut', sliceId: 'slc_typo', setAt: AT, unverified: true }));
  db.prepare(`INSERT INTO project_usage_turns (turn_id, run_id, model, home_relay_id, project_id, slice_id, at, day, filed_at) VALUES ('turn-1', 'run-1', 'model-a', ?, 'prj_walnut', 'slc_typo', ?, '2026-12-01', ?)`).run(HOME, AT, AT);
  const kept = { kind: 'stale_in_progress', sliceId: 'slc_soil', sliceKey: 's1', since: AT, text: 'In progress, no activity for 3 days.' };
  const answer = { ok: true, relay: 'lab-relay', projectId: 'prj_walnut', page: { ...PAGE, warnings: [kept] } };
  const fx = boot({ answers: [answer, answer], db });
  const first = await fx.page.read(HOME, 'walnut');
  assert.deepEqual(first.body.warnings, [kept, {
    kind: 'usage_unattributed',
    since: AT,
    text: 'Usage on this relay is booked under a project link that is not checked or not known: project prj_walnut, slice slc_typo: 1 turn (PROJECT_LINK_UNCHECKED).',
  }]);
  db.prepare(`UPDATE conversations SET project_ref_json = ? WHERE id = 'c-mine'`).run(JSON.stringify({ homeRelayId: HOME, projectId: 'prj_walnut', sliceId: 'slc_typo', setAt: AT }));
  const second = await fx.page.read(HOME, 'walnut');
  assert.deepEqual(second.body.warnings, [kept]);
});

test('usage: the page asks the home for the whole usage block only when asked; an older home\'s block passes either way', async () => {
  const block = { measure: 'tokens+cost', totals: { turns: 4 }, slices: [{ sliceId: 'slc_soil', key: 's1', milestoneId: 'mil_1', turns: 4 }], milestones: [], weeks: [] };
  const sums = { measure: 'tokens+cost', slices: { slc_soil: { turns: 4 } }, milestones: {}, releaseGroups: {} };
  const fx = boot({ answers: [
    { ok: true, relay: 'lab-relay', projectId: 'prj_walnut', page: { ...PAGE, usage: null, usageSums: sums } },
    { ok: true, relay: 'lab-relay', projectId: 'prj_walnut', page: { ...PAGE, usage: block, usageSums: sums } },
    { ok: true, relay: 'lab-relay', projectId: 'prj_walnut', page: { ...PAGE, usage: block } },
  ] });
  const plain = await fx.page.read(HOME, 'walnut');
  assert.deepEqual(fx.calls.filter((row) => row.path === PATHS.owner_page).at(-1).body, { args: { projectId: 'walnut' } });
  assert.deepEqual([plain.body.usage, plain.body.usageSums], [null, sums]);
  const asked = await fx.page.read(HOME, 'walnut', { usage: true });
  assert.deepEqual(fx.calls.filter((row) => row.path === PATHS.owner_page).at(-1).body, { args: { projectId: 'walnut', usage: true } });
  assert.deepEqual(asked.body.usage, block);
  const older = await fx.page.read(HOME, 'walnut');
  assert.deepEqual([older.body.usage, 'usageSums' in older.body], [block, false], 'an older home sends its block always; the page reads its sums from it');
});

test('older history: historyBefore is a change number; the answer is the history alone', async () => {
  const fx = boot({ answers: [{ ok: true, relay: 'lab-relay', projectId: 'prj_walnut', history: { entries: [{ seq: 4 }], before: 4, more: false } }] });
  for (const bad of ['x', '0', '-3', '1.5']) {
    const refused = await fx.page.read(HOME, 'walnut', { historyBefore: bad });
    assert.deepEqual([refused.status, refused.body.code, refused.body.details], [400, E.invalid, { field: 'historyBefore' }], bad);
  }
  assert.equal(fx.calls.length, 0, 'a bad number asks nobody');
  const { status, body } = await fx.page.read(HOME, 'walnut', { historyBefore: '9' });
  assert.equal(status, 200);
  assert.deepEqual(fx.calls.at(-1).body, { args: { projectId: 'walnut', historyBefore: 9 } });
  assert.deepEqual(body, { ok: true, homeRelayId: HOME, projectId: 'prj_walnut', history: { entries: [{ seq: 4 }], before: 4, more: false } });
});

test('a home below level 4: the stored level is read again from its identity; still below, or no identity route, is PROJECT_HOME_OUTDATED', async () => {
  const older = { ...LAB, projectsLevel: undefined };
  for (const [identity, level] of [[{ remoteRelays: { projects: 3 } }, 3], [answered(404, null, CODES.notFound), 0], [{ remoteRelays: {} }, 0]]) {
    const fx = boot({ entries: [older], identity });
    const { status, body } = await fx.page.read(HOME, 'walnut');
    assert.equal(status, 409);
    assert.equal(body.code, CODES.projectHomeOutdated);
    assert.match(body.error, /^lab-relay runs an older OAR .* open the project there\.$/);
    assert.deepEqual(body.details, { homeRelayId: HOME, relayName: 'lab-relay', url: LAB.url, lastSeenAt: AT, capability: 'remoteRelays.projects', level, needed: 4 });
    assert.deepEqual(fx.calls.map((row) => row.path), ['/api/relay/identity'], 'no page asked');
    assert.equal(fx.calls[0].timeoutMs, 5_000);
  }
  const fresh = boot({ entries: [older], identity: { remoteRelays: { projects: 4 } }, answers: [{ ok: true, page: PAGE }] });
  assert.equal((await fresh.page.read(HOME, 'walnut')).status, 200, 'a home updated since its last probe opens');
  // Its peer route missing after all (a 404 without a code of its own).
  const gone = boot({ answers: [answered(404, { error: 'Not found' })] });
  assert.equal((await gone.page.read(HOME, 'walnut')).body.code, CODES.projectHomeOutdated);
  // A 404 with the home's code is its answer.
  const missing = boot({ answers: [answered(404, { ok: false, code: E.notFound, error: 'No project "walnut".' })] });
  const refused = await missing.page.read(HOME, 'walnut');
  assert.deepEqual([refused.status, refused.body.code, refused.body.error, refused.body.details], [404, E.notFound, 'No project "walnut".', { relayName: 'lab-relay' }]);
});

test('a home that refuses this relay\'s key is PROJECT_HOME_NOT_PAIRED, never offline; one not paired here is PROJECT_HOME_UNPAIRED', async () => {
  for (const error of [answered(403, { ok: false, code: CODES.peerKeyRequired, error: 'no' }, CODES.peerKeyRequired), answered(401, null, CODES.unauthorized)]) {
    for (const call of [(page) => page.read(HOME, 'walnut'), (page) => page.write(HOME, 'walnut', { op: 'slice.reopen' })]) {
      const fx = boot({ answers: [error] });
      const { status, body } = await call(fx.page);
      assert.deepEqual([status, body.code], [403, CODES.projectHomeNotPaired]);
      assert.match(body.error, /^lab-relay does not take this relay's calls as a pairing now: /);
      assert.equal(body.details.homeRelayId, HOME);
    }
  }
  const identityRefused = boot({ entries: [{ ...LAB, projectsLevel: 0 }], identity: answered(401, null, CODES.unauthorized) });
  assert.equal((await identityRefused.page.read(HOME, 'walnut')).body.code, CODES.projectHomeNotPaired);
  const oneWay = boot({ entries: [{ ...LAB, peerTokenState: 'unlisted' }] });
  const unlisted = await oneWay.page.read(HOME, 'walnut');
  assert.deepEqual([unlisted.status, unlisted.body.code, oneWay.calls.length], [403, CODES.projectHomeNotPaired, 0]);
  for (const [entries, relayId] of [[[LAB], 'instance-nobody'], [[{ ...LAB, inboundOnly: true }], HOME], [[{ ...LAB, identityHold: true }], HOME]]) {
    const fx = boot({ entries });
    const { status, body } = await fx.page.read(relayId, 'walnut');
    assert.deepEqual([status, body.code, fx.calls.length], [409, CODES.projectHomeUnpaired, 0], relayId);
  }
});

test('a home that does not answer a read is PROJECT_HOME_OFFLINE with its name and when it was last seen; a 500 is its answer', async () => {
  for (const error of [offlineError('ETIMEDOUT'), offlineError('ECONNREFUSED'), answered(503, null), answered(502, { error: 'Bad gateway' })]) {
    const fx = boot({ answers: [error] });
    const { status, body } = await fx.page.read(HOME, 'walnut');
    assert.deepEqual([status, body.code], [503, CODES.projectHomeOffline], error.detail || error.status);
    assert.equal(body.error, `lab-relay, the project's home, is offline (last seen ${AT}). Nothing was read; try again when it is back.`);
    assert.deepEqual(body.details, { homeRelayId: HOME, relayName: 'lab-relay', url: LAB.url, lastSeenAt: AT });
  }
  const broken = boot({ answers: [answered(500, { ok: false, code: 'INTERNAL', error: 'The home broke.' })] });
  const out = await broken.page.read(HOME, 'walnut');
  assert.deepEqual([out.status, out.body.code, out.body.error], [500, 'INTERNAL', 'The home broke.']);
});

test('a write: one owner op with a write id minted here; its answer passed on; slow ops wait longer', async () => {
  const fx = boot({ answers: [{ ok: true, relay: 'lab-relay', op: 'slice.reopen', told: ['x'] }, { ok: true, op: 'slice.check_again' }] });
  const { status, body } = await fx.page.write(HOME, 'walnut', { op: 'slice.reopen', params: { sliceId: 's1' }, body: { reason: 'again' }, extra: 'dropped' });
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true, op: 'slice.reopen', told: ['x'], homeRelayId: HOME });
  assert.deepEqual(fx.calls[0], {
    relay: 'r-lab', method: 'POST', path: PATHS.owner_write, hops: 1, timeoutMs: PROJECT_OWNER_WRITE_TIMEOUT_MS,
    body: { args: { op: 'slice.reopen', projectId: 'walnut', params: { sliceId: 's1' }, body: { reason: 'again' }, writeId: 'write-1' } },
  });
  await fx.page.write(HOME, 'walnut', { op: 'slice.check_again', params: [], body: 'x' });
  assert.equal(fx.calls[1].timeoutMs, PROJECT_OWNER_SLOW_OP_TIMEOUT_MS);
  assert.deepEqual([fx.calls[1].body.args.params, fx.calls[1].body.args.body, fx.calls[1].body.args.writeId], [{}, {}, 'write-2']);
  for (const input of [{}, { op: '  ' }]) {
    const refused = await fx.page.write(HOME, 'walnut', input);
    assert.deepEqual([refused.status, refused.body.code], [400, E.invalid]);
  }
  assert.deepEqual([(await fx.page.write(HOME, '', { op: 'slice.reopen' })).status, fx.calls.length], [400, 2]);
});

test('a write without an answer is sent once more under the same write id; still none: its outcome is unknown, or nothing was sent', async () => {
  const once = boot({ answers: [offlineError('ETIMEDOUT'), { ok: true, op: 'slice.reopen' }] });
  assert.equal((await once.page.write(HOME, 'walnut', { op: 'slice.reopen' })).status, 200);
  assert.deepEqual(once.calls.map((row) => row.body.args.writeId), ['write-1', 'write-1']);

  const unsure = boot({ answers: [offlineError('ETIMEDOUT'), answered(504, null)] });
  const lost = await unsure.page.write(HOME, 'walnut', { op: 'slice.reopen' });
  assert.deepEqual([lost.status, lost.body.code, lost.body.details.outcome, lost.body.details.writeId], [503, CODES.projectHomeOffline, 'unknown', 'write-1']);
  assert.equal(lost.body.error, `lab-relay did not answer after the change was sent (last seen ${AT}): the change may have reached lab-relay; the page is read again.`);
  assert.equal(unsure.calls.length, 2);

  const unsent = boot({ answers: [offlineError('ECONNREFUSED'), offlineError('ECONNREFUSED')] });
  const none = await unsent.page.write(HOME, 'walnut', { op: 'slice.reopen' });
  assert.deepEqual([none.status, none.body.code, 'outcome' in none.body.details, 'writeId' in none.body.details], [503, CODES.projectHomeOffline, false, false]);
  assert.match(none.body.error, /Nothing was sent or changed/);

  // An unsure first send keeps the outcome unknown when the resend is refused unsent.
  const mixed = boot({ answers: [answered(503, null), offlineError('ECONNREFUSED')] });
  assert.equal((await mixed.page.write(HOME, 'walnut', { op: 'slice.reopen' })).body.details.outcome, 'unknown');

  // A refusal is an answer: not sent again.
  const refused = boot({ answers: [answered(403, { ok: false, code: 'REMOTE_RELAY_PERMISSION', error: 'Not at this level.', details: { needed: 'manage' } })] });
  const out = await refused.page.write(HOME, 'walnut', { op: 'milestone.close' });
  assert.deepEqual([out.status, out.body.code, out.body.error, out.body.details], [403, 'REMOTE_RELAY_PERMISSION', 'Not at this level.', { needed: 'manage', relayName: 'lab-relay' }]);
  assert.equal(refused.calls.length, 1);

  // A 502/503/504 with the home's own code is its answer too: passed on, not
  // sent again, and never an unknown outcome.
  for (const status of [502, 503, 504]) {
    const coded = boot({ answers: [answered(status, { ok: false, code: 'PROJECT_UNAVAILABLE', error: 'The tracker is not ready.', details: { retryAfterMs: 5000 } })] });
    const busy = await coded.page.write(HOME, 'walnut', { op: 'slice.reopen' });
    assert.deepEqual([busy.status, busy.body.code, busy.body.error, busy.body.details], [status, 'PROJECT_UNAVAILABLE', 'The tracker is not ready.', { retryAfterMs: 5000, relayName: 'lab-relay' }], String(status));
    assert.equal(coded.calls.length, 1, String(status));
  }
});

test('the home\'s refusals pass through clipped; a project moved here or to a paired relay says where', async () => {
  const long = boot({ answers: [answered(409, { ok: false, code: 'C'.repeat(300), error: 'e'.repeat(900), details: { big: 'x'.repeat(5000) } })] });
  const clipped = await long.page.write(HOME, 'walnut', { op: 'slice.reopen' });
  assert.deepEqual([clipped.status, clipped.body.code.length, clipped.body.error.length, clipped.body.details], [409, 100, 500, { relayName: 'lab-relay' }]);

  const here = boot({ answers: [answered(409, { ok: false, code: E.moved, error: 'Moved.', details: { homeRelayId: SELF } })] });
  assert.deepEqual((await here.page.read(HOME, 'walnut')).body.details, { homeRelayId: SELF, relayName: 'lab-relay', here: true });
  const there = boot({ answers: [answered(409, { ok: false, code: E.moved, error: 'Moved.', details: { homeRelayId: 'instance-far' } })] });
  assert.deepEqual((await there.page.write(HOME, 'walnut', { op: 'slice.reopen' })).body.details.relay, { name: 'far-relay', url: FAR.url });
  const unknown = boot({ answers: [answered(409, { ok: false, code: E.moved, error: 'Moved.', details: { homeRelayId: 'instance-gone' } })] });
  assert.equal((await unknown.page.read(HOME, 'walnut')).body.details.relay, null);
});

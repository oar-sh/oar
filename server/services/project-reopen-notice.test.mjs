import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PEER_ROUTES, REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { createProjectParts, createProjectTool } from './project-tool.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import {
  PROJECT_REOPENED_ACTION,
  REOPEN_NOTICE_RATE_MAX,
  REOPEN_NOTICE_SKIPPED as SKIPPED,
  createProjectReopenNotice,
  reopenRecipients,
} from './project-reopen-notice.mjs';

// The owner's Reopen tells the sessions that worked on the slice: whom it
// names, how this relay's and a paired relay's sessions are told, and what a
// paired relay takes.

const AT = '2026-12-01T08:00:00.000Z';
const HOME = 'instance-bench';
const LAB = 'instance-lab';
const OTHER = 'instance-shed';
const quiet = { log() {}, warn() {} };
const LAB_ENTRY = { id: 'r-lab', relayId: LAB, name: 'lab-relay', url: 'https://relay-b.example.test', epoch: 0 };
const OTHER_ENTRY = { id: 'r-shed', relayId: OTHER, name: 'shed-relay', url: 'https://relay-c.example.test', epoch: 0 };
const agent = (relayId, conversationId, extra = {}) => ({ kind: 'agent', relayId, conversationId, calledAs: 'relay_tool', relayName: null, ...extra });
const PROJECT = { id: 'prj_walnut', key: 'walnut' };
const ANSWER = { ok: true, projectId: 'prj_walnut', sliceId: 'slc_soil', state: 'implemented', version: 7 };

function slice(extra = {}) {
  return {
    id: 'slc_soil',
    key: 'soil',
    state: 'verified',
    implemented: { relayId: HOME, conversationId: 'c-maker', kind: 'agent', commit: 'c'.repeat(40), branch: 'feat/soil', at: AT },
    verified: { by: agent(LAB, 'c-checker'), commit: 'c'.repeat(40), note: 'ran it', at: AT },
    ...extra,
  };
}

test('the reopen path is a project peer path and its peer route', () => {
  assert.equal(REMOTE_RELAY_PROJECT_PEER_PATHS[PROJECT_REOPENED_ACTION], '/api/remote-projects/reopened');
  assert.ok(REMOTE_RELAY_PEER_ROUTES.includes('POST /api/remote-projects/reopened'));
});

test('whom a reopen tells: the implementer and the verifier; on an owner-verified slice the session that asked; never a person or an import session', () => {
  assert.deepEqual(reopenRecipients(slice()), [
    { relayId: HOME, conversationId: 'c-maker', roles: ['implemented'] },
    { relayId: LAB, conversationId: 'c-checker', roles: ['verified'] },
  ]);
  // The owner verified it on a session's request.
  const owner = slice({ verified: { by: { kind: 'person' }, proposedBy: agent(HOME, 'c-asker'), ownerNote: 'fine', verificationId: 'vrf_1', at: AT } });
  assert.deepEqual(reopenRecipients(owner).map((entry) => [entry.conversationId, entry.roles]), [['c-maker', ['implemented']], ['c-asker', ['proposed']]]);
  // One session in two roles is told once.
  const same = slice({ verified: { by: { kind: 'person' }, proposedBy: agent(HOME, 'c-maker'), at: AT } });
  assert.deepEqual(reopenRecipients(same), [{ relayId: HOME, conversationId: 'c-maker', roles: ['implemented', 'proposed'] }]);
  // An import's records, a person's and a record without a session name nobody.
  const imported = slice({
    implemented: { relayId: HOME, conversationId: null, commit: 'c'.repeat(40), at: AT },
    verified: { by: agent(HOME, 'c-import', { importer: true }), at: AT },
  });
  assert.deepEqual(reopenRecipients(imported), []);
  assert.deepEqual(reopenRecipients(slice({ implemented: { relayId: HOME, conversationId: 'c-owner', kind: 'person', at: AT }, verified: { by: { kind: 'person' }, at: AT } })), []);
  assert.deepEqual(reopenRecipients(null), []);
});

/** The home: a fake event service and a fake client to the paired relays. */
function home({ answer = async () => ({ ok: true, told: true }), entries = [LAB_ENTRY], live = (id) => (id === 'c-gone' ? null : id) } = {}) {
  const recorded = [];
  const requests = [];
  const logs = [];
  const parts = {
    selfRelayId: () => HOME,
    relayEvents: () => ({
      recordProjectVerification(call) {
        recorded.push({ verification: true, ...call });
        return live(call.conversationId);
      },
      recordProjectReopened(call) {
        recorded.push(call);
        const seen = new Set();
        return call.sessions.map((session) => {
          const to = live(session.conversationId);
          if (!to) return { conversationId: session.conversationId, to: null };
          if (seen.has(to)) return { conversationId: session.conversationId, to: null, same: true };
          seen.add(to);
          return { conversationId: session.conversationId, to };
        });
      },
    }),
  };
  const client = {
    async request(entry, method, path, options) {
      requests.push({ relay: entry.relayId, method, path, ...options });
      return answer(entry, options);
    },
  };
  const notice = createProjectReopenNotice({ parts, registry: { list: () => entries }, client, relayName: () => 'bench-relay', logger: { log: (line) => logs.push(line), warn() {} } });
  return { notice, recorded, requests, logs };
}

test('this relay\'s sessions are told at once; a paired relay\'s show pending and are sent with the slice, the new state and the note', async () => {
  const h = home();
  const { told, done } = h.notice.tell({ project: PROJECT, slice: slice(), answer: ANSWER, note: 'The import drops a row.' });
  assert.deepEqual(told.map((entry) => [entry.relay, entry.conversationId, entry.outcome]), [['this', 'c-maker', 'told'], ['paired', 'c-checker', 'pending']]);
  assert.equal(h.recorded.length, 1);
  assert.deepEqual(h.recorded[0].sessions, [{ conversationId: 'c-maker', roles: ['implemented'] }]);
  assert.deepEqual(h.recorded[0].relay, { name: 'bench-relay' });
  assert.deepEqual(h.recorded[0].detail, {
    projectId: 'prj_walnut', projectKey: 'walnut', sliceId: 'slc_soil', sliceKey: 'soil', state: 'implemented', version: 7, ownerNote: 'The import drops a row.',
  });
  const ended = await done;
  assert.deepEqual(ended.map((entry) => [entry.conversationId, entry.outcome]), [['c-maker', 'told'], ['c-checker', 'told']]);
  assert.equal(h.requests.length, 1);
  assert.deepEqual([h.requests[0].relay, h.requests[0].method, h.requests[0].path], [LAB, 'POST', '/api/remote-projects/reopened']);
  assert.deepEqual(h.requests[0].body.args, {
    projectId: 'prj_walnut', projectKey: 'walnut', sliceId: 'slc_soil', sliceKey: 'soil', state: 'implemented', version: 7, ownerNote: 'The import drops a row.',
    homeRelayId: HOME, conversationId: 'c-checker', roles: ['verified'],
  });
  assert.ok(h.logs.some((line) => /reopen notice .*→ told/.test(line)), h.logs.join('\n'));
});

test('an archived or deleted session is skipped without an error; the reopen\'s answer never waits on a paired relay', async () => {
  let release;
  const h = home({ answer: () => new Promise((resolve) => { release = () => resolve({ ok: true, told: true }); }) });
  const gone = slice({ implemented: { relayId: HOME, conversationId: 'c-gone', kind: 'agent', at: AT } });
  const { told, done } = h.notice.tell({ project: PROJECT, slice: gone, answer: ANSWER, note: 'why' });
  assert.deepEqual(told.map((entry) => [entry.conversationId, entry.outcome, entry.reason]), [['c-gone', 'skipped', SKIPPED.gone], ['c-checker', 'pending', undefined]]);
  let settled = false;
  done.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the paired call still runs');
  release();
  assert.deepEqual((await done).map((entry) => entry.outcome), ['skipped', 'told']);
});

test('a paired relay that is not paired, offline, too old or failing is skipped with why; never thrown', async () => {
  const notFound = Object.assign(new Error('Cannot POST'), { status: 404 });
  const cases = [
    [{ entries: [] }, SKIPPED.notPaired],
    [{ entries: [{ ...LAB_ENTRY, identityHold: true }] }, SKIPPED.notPaired],
    [{ entries: [{ ...LAB_ENTRY, lastStatus: 'offline' }] }, SKIPPED.unreachable],
    [{ answer: async () => { throw notFound; } }, SKIPPED.tooOld],
    [{ answer: async () => { throw new Error('socket hang up'); } }, SKIPPED.failed],
    [{ answer: async () => ({ ok: true, told: false, reason: SKIPPED.noRef }) }, SKIPPED.noRef],
    [{ answer: async () => ({ ok: true, told: false, reason: 'made up' }) }, SKIPPED.failed],
  ];
  for (const [options, reason] of cases) {
    const h = home(options);
    const { done } = h.notice.tell({ project: PROJECT, slice: slice(), answer: ANSWER, note: 'why' });
    const remote = (await done).find((entry) => entry.relay === 'paired');
    assert.deepEqual([remote.outcome, remote.reason], ['skipped', reason], JSON.stringify(options.entries ?? reason));
  }
});

test('a slice no agent worked on tells nobody and calls nothing', async () => {
  const h = home();
  const { told, done } = h.notice.tell({ project: PROJECT, slice: slice({ implemented: null, verified: { by: { kind: 'person' }, at: AT } }), answer: ANSWER, note: 'why' });
  assert.deepEqual(told, []);
  assert.deepEqual(await done, []);
  assert.deepEqual([h.recorded, h.requests], [[], []]);
});

/** The paired relay: its sessions, one carrying the bench relay's project. */
function pairedRelay({ now = () => Date.parse(AT) } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const recorded = [];
  const relayEvents = {
    recordProjectReopened(call) {
      recorded.push(call);
      return call.sessions.map((session) => ({ conversationId: session.conversationId, to: session.conversationId }));
    },
    recordProjectVerification(call) {
      recorded.push({ verification: true, ...call });
      return call.conversationId;
    },
  };
  const session = (id, { ref = { homeRelayId: HOME, projectId: 'prj_walnut', sliceId: 'slc_soil', setAt: AT }, into = null } = {}) => {
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(id, id, AT, AT);
    if (ref) db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), id);
    if (into) db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run(into, id);
  };
  const parts = createProjectParts({ db, selfRelayId: () => LAB, relayEvents, now, logger: quiet });
  const benchEntry = { id: 'r-bench', relayId: HOME, name: 'bench-relay', url: 'https://relay-a.example.test', epoch: 0 };
  const entries = [benchEntry, OTHER_ENTRY];
  const registry = { list: () => entries, get: (id) => entries.find((entry) => entry.id === id) || null, selfName: () => 'lab-relay' };
  const tool = createProjectTool({ parts, registry, client: { request: async () => { throw new Error('not asked here'); } }, logger: quiet });
  tool.outbox?.stop?.();
  parts.outbox?.()?.stop?.();
  const call = (args, { entry = benchEntry, inbound = true } = {}) => tool.peer({
    action: PROJECT_REOPENED_ACTION,
    req: tagPrincipal({ headers: {}, body: { args } }, peerPrincipal(entry)),
    inbound: { inboundEnabled: () => inbound },
  });
  return { db, session, call, recorded };
}

const ARGS = {
  projectId: 'prj_walnut', projectKey: 'walnut', sliceId: 'slc_soil', sliceKey: 'soil', state: 'in_progress', version: 7,
  ownerNote: 'The import drops a row.', homeRelayId: HOME, conversationId: 'c-checker', roles: ['verified'],
};

test('a paired relay takes a notice only with a current pairing\'s key, inbound on, of the caller\'s own project, ids that are ids', async () => {
  const r = pairedRelay();
  r.session('c-checker');
  const stranger = await r.call(ARGS, { entry: { id: 'r-gone', relayId: 'instance-gone', name: 'gone' } });
  assert.deepEqual([stranger.status, stranger.body.code], [403, CODES.peerKeyRequired]);
  const off = await r.call(ARGS, { inbound: false });
  assert.deepEqual([off.status, off.body.code], [403, CODES.inboundDisabled]);
  const other = await r.call(ARGS, { entry: OTHER_ENTRY });
  assert.deepEqual([other.status, other.body.code], [403, E.ownerOnly]);
  for (const bad of [{ projectId: 'walnut; drop' }, { sliceId: 'slc_x y' }, { conversationId: '../c' }, { state: 'verified' }, { state: 'dropped' }]) {
    const answer = await r.call({ ...ARGS, ...bad });
    assert.equal(answer.status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(r.recorded, [], 'nothing recorded for a refusal');
  const ok = await r.call(ARGS);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.told, true);
  assert.equal(r.recorded.length, 1);
  assert.deepEqual(r.recorded[0].sessions, [{ conversationId: 'c-checker', roles: ['verified'] }]);
  assert.deepEqual(r.recorded[0].relay, { id: HOME, name: 'bench-relay' });
  assert.equal(r.recorded[0].detail.state, 'in_progress');
});

test('a paired relay tells a session only when its chain carries a ref to that project of the caller; else it answers no_ref and records nothing', async () => {
  const r = pairedRelay();
  r.session('c-none', { ref: null });
  r.session('c-hazel', { ref: { homeRelayId: HOME, projectId: 'prj_hazel', setAt: AT } });
  r.session('c-shed', { ref: { homeRelayId: OTHER, projectId: 'prj_walnut', setAt: AT } });
  for (const conversationId of ['c-none', 'c-hazel', 'c-shed', 'c-missing']) {
    const answer = await r.call({ ...ARGS, conversationId });
    assert.equal(answer.status, 200);
    assert.deepEqual([answer.body.told, answer.body.reason], [false, SKIPPED.noRef], conversationId);
  }
  assert.deepEqual(r.recorded, []);
  // A compacted session whose successor took the ref.
  r.session('c-old', { ref: null, into: 'c-new' });
  r.session('c-new');
  assert.equal((await r.call({ ...ARGS, conversationId: 'c-old' })).body.told, true);
  // Unknown roles are dropped; the note and keys arrive clipped and one line.
  r.session('c-roles');
  await r.call({ ...ARGS, conversationId: 'c-roles', roles: ['verified', 'admin', 'implemented'], ownerNote: 'x'.repeat(900) });
  const last = r.recorded.at(-1);
  assert.deepEqual(last.sessions[0].roles, ['verified', 'implemented']);
  assert.ok(last.detail.ownerNote.length <= 200);
});

test('a session whose inherited link the caller has not answered for is answered as one with no link, and is told nothing; once the link is checked it is told', async () => {
  const r = pairedRelay();
  const link = { homeRelayId: HOME, projectId: 'prj_walnut', sliceId: 'slc_soil', setAt: AT };
  r.session('c-helper', { ref: { ...link, unverified: true, inherited: true } });
  r.session('c-none', { ref: null });
  const pending = await r.call({ ...ARGS, conversationId: 'c-helper' });
  const none = await r.call({ ...ARGS, conversationId: 'c-none' });
  assert.deepEqual([pending.status, pending.body], [none.status, none.body]);
  assert.deepEqual([pending.body.told, pending.body.reason], [false, SKIPPED.noRef]);
  assert.deepEqual(r.recorded, []);
  // A compacted session whose successor holds the pending link: the same.
  r.session('c-old', { ref: null, into: 'c-helper' });
  assert.deepEqual((await r.call({ ...ARGS, conversationId: 'c-old' })).body, none.body);
  assert.deepEqual(r.recorded, []);
  r.db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(link), 'c-helper');
  assert.equal((await r.call({ ...ARGS, conversationId: 'c-helper' })).body.told, true);
  assert.equal(r.recorded.length, 1);
});

test('a pairing sends at most REOPEN_NOTICE_RATE_MAX notices an hour; past it the rest are skipped', async () => {
  let at = Date.parse(AT);
  const r = pairedRelay({ now: () => at });
  r.session('c-checker');
  for (let i = 0; i < REOPEN_NOTICE_RATE_MAX; i += 1) assert.equal((await r.call(ARGS)).body.told, true);
  const over = await r.call(ARGS);
  assert.deepEqual([over.body.told, over.body.reason], [false, SKIPPED.rate]);
  assert.equal(r.recorded.length, REOPEN_NOTICE_RATE_MAX);
  at += 60 * 60 * 1000;
  assert.equal((await r.call(ARGS)).body.told, true, 'an hour later it takes them again');
});

test('the hourly guard counts a call before the ref check: no_ref probes use up the pairing\'s notices', async () => {
  const r = pairedRelay();
  r.session('c-none', { ref: null });
  r.session('c-checker');
  for (let i = 0; i < REOPEN_NOTICE_RATE_MAX; i += 1) {
    const probe = await r.call({ ...ARGS, conversationId: 'c-none' });
    assert.deepEqual([probe.body.told, probe.body.reason], [false, SKIPPED.noRef], `probe ${i + 1}`);
  }
  // A session that carries the ref: the probes have used the hour up.
  const over = await r.call(ARGS);
  assert.deepEqual([over.body.told, over.body.reason], [false, SKIPPED.rate]);
  assert.deepEqual(r.recorded, []);
});

// ─── The owner's "Mark verified…" ───────────────────────────────────────────

const VERIFIED = { ok: true, projectId: 'prj_walnut', sliceId: 'slc_soil', state: 'verified', version: 8 };

test('whom a verify by hand tells: the implementer, the claim\'s holder and the session that asked; nobody verified it yet', () => {
  const held = slice({ state: 'implemented', claimed: agent(LAB, 'c-holder'), verified: { by: agent(LAB, 'c-checker'), proposedBy: agent(HOME, 'c-asker') } });
  assert.deepEqual(reopenRecipients(held, { verified: true }).map((entry) => [entry.conversationId, entry.roles]), [['c-maker', ['implemented']], ['c-holder', ['claimed']], ['c-asker', ['proposed']]]);
  assert.deepEqual(reopenRecipients(held).map((entry) => entry.conversationId), ['c-maker', 'c-checker', 'c-asker'], 'a reopen as before');
});

test('a verify by hand: this relay\'s sessions get a project_verification by hand; a paired relay\'s are sent state verified with byHand', async () => {
  const h = home();
  const worked = slice({ state: 'implemented', verified: null, claimed: agent(LAB, 'c-checker') });
  const { told, done } = h.notice.tell({ project: PROJECT, slice: worked, answer: VERIFIED, note: 'Looked at it.', verified: { overridden: 'missing', verificationId: '' } });
  assert.deepEqual(told.map((entry) => [entry.relay, entry.conversationId, entry.outcome]), [['this', 'c-maker', 'told'], ['paired', 'c-checker', 'pending']]);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.recorded[0].verification, true);
  assert.equal(h.recorded[0].conversationId, 'c-maker');
  assert.deepEqual([h.recorded[0].detail.byHand, h.recorded[0].detail.decision, h.recorded[0].detail.state, h.recorded[0].detail.overridden, h.recorded[0].detail.roles], [true, 'verify', 'verified', 'missing', ['implemented']]);
  await done;
  assert.deepEqual([h.requests[0].body.args.state, h.requests[0].body.args.byHand, h.requests[0].body.args.roles], ['verified', true, ['claimed']]);
});

test('a paired relay takes state verified only by hand, and tells it as a project_verification', async () => {
  const r = pairedRelay();
  r.session('c-checker');
  const plain = await r.call({ ...ARGS, state: 'verified' });
  assert.equal(plain.status, 400);
  assert.deepEqual(r.recorded, []);
  const ok = await r.call({ ...ARGS, state: 'verified', byHand: true, overridden: 'not_on_target', roles: ['claimed'] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.told, true);
  assert.equal(r.recorded.length, 1);
  assert.equal(r.recorded[0].verification, true);
  assert.deepEqual([r.recorded[0].detail.byHand, r.recorded[0].detail.overridden, r.recorded[0].detail.roles, r.recorded[0].relay.id], [true, 'not_on_target', ['claimed'], HOME]);
});

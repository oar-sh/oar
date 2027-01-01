import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REMOTE_RELAY_DEFAULT_PERMISSION,
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_PERMISSIONS,
  REMOTE_RELAY_PROJECT_PEER_PATHS as PEER_PATHS,
  normalizeRemoteRelayOrigin,
  normalizeRemoteRelayPermission,
  remoteRelayActionPermission,
  remoteRelayPermissionAllows,
} from '../../shared/remote-relay-contract.mjs';
import { formatRelayEventLine } from '../../shared/relay-events.mjs';
import { PROJECT_USAGE_TURNS_TABLE } from '../migrations/0050-project-usage.mjs';
import { PROJECT_ACTIVITY_ACTION, createProjectActivityHandlers } from './project-activity.mjs';
import { createProjectFilings } from './project-filings.mjs';
import { createProjectLinkGate } from './project-link-gate.mjs';
import { createPauseHold } from './project-pause-hold.mjs';
import { createProjectRemote } from './project-remote.mjs';
import { PROJECT_ERRORS as E, createProjectService } from './project-service.mjs';
import { createProjectUsage, createProjectUsageBooking, onPendingLinkTurn } from './project-usage.mjs';
import { USAGE_SNAPSHOT_FIELD } from './project-usage-snapshot.mjs';
import { RemoteRelayError, remoteRelayHttpError } from './remote-relay-client.mjs';
import { failure } from './remote-relay-replies.mjs';
import { schemaDatabase } from './schema-template-test-harness.mjs';
import { settleSessionProject } from './session-project-inherit.mjs';
import { createSessionProjectRefs } from './session-project-ref.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';

// Invented relays, sessions and projects only. Relay B is "this relay": the
// calling session conv-maker and the new session conv-child live here.
// Relay A keeps the project, relay C is a third paired relay.
const SELF = 'relay-b-instance';
const HOME = 'relay-a-instance';
const THIRD = 'relay-c-instance';
const PROJECT = 'prj_alpha01';
const SLICE = 'slc_one01';
const AT = '2026-12-01T10:00:00.000Z';
const NOW = Date.parse(AT);
const MAKER = 'conv-maker';
const CHILD = 'conv-child';
const IDENTITY_PATH = '/api/relay/identity';
const quiet = { log() {}, warn() {} };
const owner = { kind: 'person' };
const HERE = { id: 'local', name: 'relay B', relayId: SELF, local: true };
const INHERITED = { homeRelayId: HOME, projectId: PROJECT, sliceId: SLICE };
// The link as the new session stores it until its home answered.
const PENDING = { ...INHERITED, unverified: true, inherited: true };
// The gate's wait for an answer runs on an unref'd timer: a test that waits
// for it alone would let the event loop drain on a runner that does not hold
// the process for a pending test. This timer holds it until the file is done.
const keepAlive = setInterval(() => {}, 2 ** 30);
test.after(() => clearInterval(keepAlive));
// Lets what is already answered run on; nothing here waits on a clock.
const turns = async (n = 5) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

const viewOf = (project = {}) => ({
  ok: true,
  project: { id: PROJECT, key: 'alpha', state: 'active', archived: false, rules: '', ...project },
  milestones: [{ slices: [{ id: SLICE, key: 's1' }] }],
});
const refused = (status, code) => (entry) => { throw remoteRelayHttpError(entry, status, { ok: false, code, error: `refused: ${code}` }); };
const offline = () => { throw new RemoteRelayError(CODES.offline, 'the relay did not answer'); };

function addConversation(db, id) {
  db.prepare("INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Chat', ?, ?)").run(id, AT, AT);
}

/**
 * This relay with the real ref store, the real settle path, the real gate
 * of an inherited link and the real pause hold; the paired relays are
 * `answer(entry, body)` for read_project and `identity(entry)` for the
 * identity read (both read off `w`, so a test can change them). Every call
 * to a paired relay is recorded in `calls`. A project call waits at most
 * `timeoutMs` for the settle. A turn filed under a pending link wakes the
 * gate as the project tool wires it; `pull()` is the home asking this relay
 * for the project's usage (the answer first, then the gate is woken).
 */
function world({ answer = () => viewOf(), identity = () => ({ remoteRelays: { projects: 1 } }), entries = null, approve = true, ref = INHERITED, timeoutMs = 5000, buildOrigin = null } = {}) {
  const db = schemaDatabase();
  addConversation(db, MAKER);
  addConversation(db, CHILD);
  const refs = createSessionProjectRefs({ db, selfRelayId: () => SELF, now: () => NOW });
  if (ref) refs.write(MAKER, ref);
  const w = { db, refs, calls: [], cards: [], events: [], warnings: [], answer, identity, approve };
  w.entries = entries || [
    { id: 'r-a', relayId: HOME, name: 'relay A', url: 'https://relay-a.example.test', permission: 'full' },
    { id: 'r-c', relayId: THIRD, name: 'relay C', url: 'https://relay-c.example.test', permission: 'full' },
  ];
  const registry = {
    list: () => w.entries,
    resolve: (name) => {
      const found = w.entries.find((entry) => entry.name.toLowerCase() === String(name || '').toLowerCase());
      return found ? { relay: found } : { error: 'unknown', names: [] };
    },
    selfName: () => 'relay B',
  };
  const client = {
    request: async (entry, method, path, opts = {}) => {
      w.calls.push({ relayId: entry.relayId, method, path, body: opts.body ?? null });
      if (method === 'GET' && path === IDENTITY_PATH) return w.identity(entry);
      if (method === 'POST' && path === PEER_PATHS.read_project) return w.answer(entry, opts.body);
      if (method === 'POST' && path === PEER_PATHS.list_projects) return { ok: true, projects: [{ id: PROJECT, key: 'alpha' }] };
      if (method === 'POST' && path === PEER_PATHS.next_slice) return { ok: true, projectId: PROJECT, slice: null };
      throw remoteRelayHttpError(entry, 404, { ok: false, error: 'Not found' });
    },
  };
  const usage = createProjectUsage({ db, now: () => NOW, logger: quiet });
  w.remoteUsage = usage;
  const remote = createProjectRemote({
    parts: { usage: () => usage, database: () => db },
    linkGate: (call, relay, options) => w.gate.pass(call, relay, options),
    registry,
    client,
    projectRefs: refs,
    ...(buildOrigin ? { buildOrigin } : {}),
    mapRemoteError: (error, relay) => failure(502, String(error?.code || CODES.offline), String(error?.message || ''), { relay: relay?.name }),
    logger: quiet,
  });
  w.remote = remote;
  w.relayEvents = { recordProjectOutbox: (input) => { w.events.push(input); return input.conversationId; } };
  w.logger = { warn: (line) => w.warnings.push(line) };
  w.projectTool = {
    settleSessionRef: (input) => remote.settleSessionRef(input),
    holdPaused: createPauseHold({ requestApproval: async (request) => { w.cards.push(request); return typeof w.approve === 'function' ? w.approve(request) : w.approve; } }),
    settleLink: (session, creator) => w.gate.settle(session, creator),
  };
  w.gate = createProjectLinkGate({
    projectRefs: refs,
    settleSessionRef: (input) => w.projectTool.settleSessionRef(input),
    holdPaused: (...args) => w.projectTool.holdPaused(...args),
    localTarget: async () => HERE,
    relayEvents: () => w.relayEvents,
    timeoutMs,
    logger: w.logger,
  });
  // create_session on this relay by conv-maker, naming no project.
  w.settle = (args = { title: 'Helper' }) => settleSessionProject({
    action: 'create_session', args, local: true, relay: HERE, conversationId: MAKER, caller: { conversationId: MAKER },
    projectRefs: refs, projectTool: w.projectTool, logger: w.logger,
  });
  // The create as the dispatcher runs it: settle, the bootstrap's write, then the settle with the home.
  w.create = async (args) => {
    const linked = await w.settle(args);
    if (linked.ref) refs.writeChecked(CHILD, linked.ref);
    w.linked = linked;
    w.settled = linked.later ? linked.later(CHILD) : null;
    return linked;
  };
  w.link = (id = CHILD) => {
    const stored = refs.read(id);
    if (!stored) return null;
    const { setAt: _setAt, ...rest } = stored;
    return rest;
  };
  w.asked = () => w.calls.filter((call) => call.path === PEER_PATHS.read_project);
  // A project call of `session` to relay A, as relay_tool runs it.
  w.call = (action = 'read_project', args = { project: PROJECT }, session = CHILD) => remote.run({ conversationId: session, req: null, signal: null }, action, args, w.entries.find((entry) => entry.relayId === HOME));
  w.snapshots = () => w.calls.filter((call) => call.body && USAGE_SNAPSHOT_FIELD in call.body);
  w.woken = [];
  onPendingLinkTurn(db, (session) => { w.woken.push(session); w.gate.wake(session); });
  w.booking = createProjectUsageBooking({ db, now: () => NOW, logger: quiet });
  w.pull = () => {
    const part = usage.peerAnswer({ homeRelayId: HOME, projectId: PROJECT });
    w.gate.wakeHome({ homeRelayId: HOME, projectId: PROJECT });
    return part;
  };
  return w;
}

const dropRow = (code, to = MAKER) => ({
  conversationId: to,
  deliveryId: `session-link:${CHILD}`,
  relay: { id: HOME, name: 'relay A' },
  detail: { projectId: PROJECT, rows: [{ action: 'session_link', sessionId: CHILD, sliceId: SLICE, outcome: 'refused', code }] },
});

// ─── What a new session inherits ─────────────────────────────────────────────

test('a creator with a project of this relay: the link is checked here and nobody is asked', async () => {
  const w = world({ ref: null });
  const service = createProjectService({ db: w.db, selfRelayId: SELF, now: () => NOW });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  const own = w.refs.resolve('alpha', 's1');
  w.refs.write(MAKER, own);

  const linked = await w.settle();
  // The ids go on for the machine; the card names the keys read here.
  assert.deepEqual(linked, { args: { title: 'Helper', project: own.projectId, slice: own.sliceId }, ref: null, note: '', shown: { project: 'alpha', slice: 's1' } });
  assert.equal(linked.later, undefined);
  assert.deepEqual(w.calls, []);

  // An archived project of this relay is not passed on, and still nobody is asked.
  service.updateProject(owner, 'alpha', { archived: true });
  const refusedHere = await w.settle();
  assert.deepEqual(refusedHere.args, { title: 'Helper' });
  assert.equal(refusedHere.ref, null);
  assert.match(refusedHere.note, /was not passed on \(PROJECT_ARCHIVED\)/);
  assert.equal(refusedHere.later, undefined);
  assert.deepEqual(w.calls, []);
});

test('a creator with a project on a paired relay: its ref is copied and the settle with that relay is handed back', async () => {
  const w = world();
  const linked = await w.settle();
  assert.deepEqual(linked.args, { title: 'Helper', project: PROJECT, slice: SLICE });
  assert.deepEqual(linked.ref, PENDING);
  assert.equal(linked.note, '');
  assert.equal(typeof linked.later, 'function');
  // The key of a paired home's project is not known here: the card names none, and no id either.
  assert.equal(linked.shown, undefined);
  // Nothing left this relay before the session exists.
  assert.deepEqual(w.calls, []);
});

test('a creator linked to a milestone of a project on a paired relay: the new session inherits the project, not the milestone', async () => {
  const lead = { homeRelayId: HOME, projectId: PROJECT, sliceId: null, milestoneId: 'mst_one01' };
  const w = world({ ref: lead });
  assert.deepEqual(w.link(MAKER), lead);
  const linked = await w.create();
  assert.deepEqual(linked.ref, { homeRelayId: HOME, projectId: PROJECT, sliceId: null, unverified: true, inherited: true });
  await w.settled;
  assert.deepEqual(w.link(), { homeRelayId: HOME, projectId: PROJECT, sliceId: null });
  assert.deepEqual(w.link(MAKER), lead);
  assert.ok(!JSON.stringify(w.calls).includes('mst_one01'));
});

test('a creator with no project: nothing is inherited and nothing is settled', async () => {
  const w = world({ ref: null });
  const linked = await w.settle();
  assert.deepEqual(linked, { args: { title: 'Helper' }, ref: null, note: '' });
  assert.deepEqual(w.calls, []);
});

test('project "none" turns the inheritance off: no link and nothing to settle', async () => {
  const w = world();
  const none = await w.settle({ title: 'Helper', project: null });
  assert.equal(none.ref, null);
  assert.equal(none.later, undefined);
  assert.deepEqual(w.calls, []);
});

// ─── The create does not wait ────────────────────────────────────────────────

test('a home that never answers: the create returns with the copied link, and the settle stays open', async () => {
  const w = world({ identity: () => new Promise(() => {}) });
  const linked = await w.create();
  assert.deepEqual(linked.ref, PENDING);
  await turns();
  const state = await Promise.race([w.settled.then(() => 'settled'), Promise.resolve('open')]);
  assert.equal(state, 'open');
  assert.deepEqual(w.link(), PENDING);
  assert.deepEqual(w.events, []);
  assert.deepEqual(w.cards, []);
});

// ─── One test per answer of the home ─────────────────────────────────────────

test('the home answers for the project: the link is checked', async () => {
  const w = world();
  await w.create();
  assert.deepEqual(w.link(), PENDING);
  await w.settled;
  assert.deepEqual(w.link(), INHERITED);
  assert.deepEqual(w.events, []);
  assert.deepEqual(w.cards, []);
  assert.deepEqual(w.warnings, []);
});

test('the home answers for a link the creator held unchecked: the new session\'s copy is checked', async () => {
  const w = world({ ref: { ...INHERITED, unverified: true } });
  await w.create();
  assert.deepEqual(w.link(), PENDING);
  await w.settled;
  assert.deepEqual(w.link(), INHERITED);
  // The creator's own ref is not this settle's to change.
  assert.deepEqual(w.link(MAKER), { ...INHERITED, unverified: true });
});

test('the home answers paused, the owner allows: the card is the create_session pause card on the calling turn, for the link; the link is checked', async () => {
  const w = world({ answer: () => viewOf({ state: 'paused', pausedUntil: '2027-01-15T00:00:00Z' }), approve: true });
  await w.create();
  await w.settled;
  assert.equal(w.cards.length, 1);
  const card = w.cards[0];
  assert.equal(card.conversationId, MAKER);
  assert.equal(card.action, 'create_session');
  assert.deepEqual(card.pausedProject, { key: 'alpha', pausedUntil: '2027-01-15T00:00:00.000Z', link: CHILD });
  assert.deepEqual(card.args, { title: 'Helper', project: PROJECT, slice: SLICE });
  assert.deepEqual(w.link(), INHERITED);
  assert.deepEqual(w.events, []);
});

test('the home answers paused, the owner denies: the link is dropped and the calling session is told', async () => {
  const w = world({ answer: () => viewOf({ state: 'paused' }), approve: false });
  await w.create();
  await w.settled;
  assert.equal(w.cards.length, 1);
  assert.equal(w.link(), null);
  const expected = dropRow(E.paused);
  expected.detail.projectKey = 'alpha';
  assert.deepEqual(w.events, [expected]);
});

test('the home answers paused and the calling session has no running turn: the link is dropped and the calling session is told', async () => {
  const w = world({ answer: () => viewOf({ state: 'paused' }), approve: { approved: false, code: CODES.noTurn } });
  await w.create();
  await w.settled;
  assert.equal(w.cards.length, 1);
  assert.equal(w.link(), null);
  const expected = dropRow(E.paused);
  expected.detail.projectKey = 'alpha';
  assert.deepEqual(w.events, [expected]);
});

test('the home answers archived: the link is dropped and the calling session is told', async () => {
  const w = world({ answer: () => viewOf({ archived: true }) });
  await w.create();
  await w.settled;
  assert.equal(w.link(), null);
  assert.deepEqual(w.events, [dropRow(E.archived)]);
  assert.deepEqual(w.cards, []);
  // The creator keeps its own link: its next project call hears of the archive itself.
  assert.deepEqual(w.link(MAKER), INHERITED);
});

test('the home does not know the project: the link is dropped and the calling session is told', async () => {
  const w = world({ answer: refused(404, E.notFound) });
  await w.create();
  await w.settled;
  assert.equal(w.link(), null);
  assert.deepEqual(w.events, [dropRow(E.notFound)]);
});

test('each refusing answer of the home drops the link with its own code in the row', async () => {
  const answers = [
    [E.archived, refused(409, E.archived)],
    [E.notFound, refused(404, E.notFound)],
    [E.deleted, refused(410, E.deleted)],
    // The project is there, the inherited slice is not.
    [E.sliceNotFound, () => ({ ...viewOf(), milestones: [{ slices: [{ id: 'slc_other01', key: 's9' }] }] })],
  ];
  for (const [code, answer] of answers) {
    const w = world({ answer });
    await w.create();
    await w.settled;
    assert.equal(w.link(), null, code);
    assert.deepEqual(w.events, [dropRow(code)], code);
  }
});

test('the home is offline: the link stays, marked unchecked, and nobody is told of a drop', async () => {
  const w = world({ identity: offline });
  await w.create();
  await w.settled;
  assert.deepEqual(w.link(), PENDING);
  assert.deepEqual(w.events, []);
  assert.deepEqual(w.cards, []);
});

test('an answer that is no verdict (a server error, a project that moves or moved) keeps the link unchecked', async () => {
  const answers = [
    (entry) => { throw remoteRelayHttpError(entry, 500, { ok: false, error: 'broken' }); },
    refused(409, E.moving),
    // The home takes no calls of other relays' agents just now.
    refused(403, CODES.inboundDisabled),
    (entry) => { throw remoteRelayHttpError(entry, 409, { ok: false, code: E.moved, error: 'moved', details: { homeRelayId: THIRD, projectId: PROJECT } }); },
  ];
  for (const answer of answers) {
    const w = world({ answer });
    await w.create();
    await w.settled;
    assert.deepEqual(w.link(), PENDING);
    assert.deepEqual(w.events, []);
    // A move is not followed: the third relay hears nothing.
    assert.deepEqual(w.calls.filter((call) => call.relayId !== HOME), []);
  }
});

// ─── What the settle sends ───────────────────────────────────────────────────

// A call's origin as the dispatcher builds it (remote-relay-dispatcher.mjs
// buildOrigin): the caller's id first, with its title, provider and model.
const callerOrigin = async (ctx) => normalizeRemoteRelayOrigin({
  relayId: SELF,
  relayName: 'relay B',
  relayUrl: 'https://relay-b.example.test',
  conversationId: ctx.caller.conversationId || ctx.conversationId,
  conversationTitle: ctx.caller.title || 'Planning notes',
  provider: ctx.caller.provider || 'claude',
  model: ctx.caller.model || 'model-one',
  hops: ctx.hops,
});
const LINE = [{ relayId: SELF, conversationId: CHILD }, { relayId: SELF, conversationId: MAKER }];
// One settle: the home's identity is read, then the project, with these fields and no other.
const settleCalls = (project = PROJECT) => [
  { relayId: HOME, method: 'GET', path: IDENTITY_PATH, body: null },
  { relayId: HOME, method: 'POST', path: PEER_PATHS.read_project, body: { args: { project }, origin: { relayId: SELF, relayName: 'relay B', relayUrl: 'https://relay-b.example.test', hops: 1, conversationId: CHILD } } },
];
// This relay with a dispatcher's origin and a known line of the new session.
function tellingWorld(options = {}) {
  const w = world({ buildOrigin: callerOrigin, ...options });
  w.refs.creatorLineage = () => LINE;
  return w;
}

test('every settle sends the home the same two messages, whoever started it: the project, this relay and the new session\'s bare id; not the slice, the creator, the line, a title, a provider or a model', async () => {
  const archived = { answer: () => viewOf({ archived: true }) };
  const starts = [
    ['the create', {}, async (w) => { await w.create(); await w.settled; }],
    ['the create, refused', archived, async (w) => { await w.create(); await w.settled; }],
    ['the create on a paused project the owner allows', { answer: pausedView }, async (w) => { await w.create(); await w.settled; }],
    ['the create on a paused project the owner denies', { answer: pausedView, approve: false }, async (w) => { await w.create(); await w.settled; }],
    ['the session\'s own call', archived, async (w) => { w.refs.writeChecked(CHILD, PENDING); await w.call(); }],
    ['a turn of the session', {}, async (w) => { w.refs.writeChecked(CHILD, PENDING); runTurn(w, CHILD, 'turn-1', 10); await idle(w); }],
    ['the home\'s pull', archived, async (w) => { w.refs.writeChecked(CHILD, PENDING); w.pull(); await idle(w); }],
    ['a link without a slice', { ref: { homeRelayId: HOME, projectId: PROJECT, sliceId: null } }, async (w) => { await w.create(); await w.settled; }],
  ];
  for (const [name, options, start] of starts) {
    const w = tellingWorld(options);
    await start(w);
    assert.deepEqual(w.calls, settleCalls(), name);
    const sent = JSON.stringify(w.calls);
    for (const word of [MAKER, SLICE, 'lineage', 'Planning notes', 'conversationTitle', 'provider', 'model', 'claude', 'kind']) assert.ok(!sent.includes(word), `${name}: ${word}`);
  }
});

test('a home that does not answer the settle in time got the same two messages and no more', async () => {
  const w = tellingWorld({ answer: () => new Promise(() => {}), timeoutMs: 5 });
  w.refs.writeChecked(CHILD, PENDING);
  const out = await w.call();
  assert.equal(out.body.code, CODES.projectHomeOffline, JSON.stringify(out.body));
  assert.deepEqual(w.calls, settleCalls());
  assert.deepEqual(w.link(), PENDING);
});

test('once the link is checked, a call of the session carries what any call carries: the settle alone is cut down', async () => {
  const w = tellingWorld();
  await w.create();
  await w.settled;
  assert.deepEqual(w.calls, settleCalls());
  await w.call();
  const origin = w.calls.at(-1).body.origin;
  assert.deepEqual([origin.conversationId, origin.conversationTitle, origin.model, origin.lineage], [CHILD, 'Planning notes', 'model-one', LINE]);
});

// ─── Who is asked ────────────────────────────────────────────────────────────

test('only the relay the creator\'s ref stores as the home is asked, for that project alone', async () => {
  const w = world();
  // A relay that carries the home's name under another instance id is not the home.
  w.entries.unshift({ id: 'r-x', relayId: 'relay-x-instance', name: 'relay A', url: 'https://relay-x.example.test', permission: 'full' });
  await w.create();
  await w.settled;
  assert.ok(w.calls.length > 0);
  assert.deepEqual([...new Set(w.calls.map((call) => call.relayId))], [HOME]);
  assert.equal(w.asked().length, 1);
  assert.deepEqual(w.asked()[0].body.args, { project: PROJECT });
  assert.deepEqual(w.link(), INHERITED);
});

test('a home that is not paired, or held for its identity, is not asked: the link is dropped as a named one is refused', async () => {
  const unpaired = [{ id: 'r-c', relayId: THIRD, name: 'relay C', url: 'https://relay-c.example.test', permission: 'full' }];
  const held = [{ id: 'r-a', relayId: HOME, name: 'relay A', url: 'https://relay-a.example.test', permission: 'full', identityHold: true }];
  // The relay is named as this relay knows it: by its name while it is listed, else by the id the link stores.
  for (const [entries, named] of [[unpaired, HOME], [held, 'relay A']]) {
    const w = world({ entries });
    await w.create();
    await w.settled;
    assert.deepEqual(w.calls, []);
    assert.equal(w.link(), null);
    assert.equal(w.events.length, 1);
    assert.equal(w.events[0].detail.rows[0].code, CODES.unknown);
    assert.deepEqual(w.events[0].relay, { id: HOME, name: named });
    // The session's own call is refused with the same relay.
    const own = world({ entries });
    own.refs.writeChecked(CHILD, PENDING);
    const out = await own.remote.run({ conversationId: CHILD, req: null, signal: null }, 'read_project', { project: PROJECT }, { id: 'r-a', relayId: HOME, name: 'relay A', url: 'https://relay-a.example.test', permission: 'full' });
    assert.deepEqual([out.status, out.body.code, out.body.relay], [404, CODES.unknown, named]);
    assert.deepEqual(own.calls, []);
  }
});

test('a home without the project tracker is not asked for the project: the link is dropped', async () => {
  const w = world({ identity: () => ({ remoteRelays: {} }) });
  await w.create();
  await w.settled;
  assert.deepEqual(w.asked(), []);
  assert.equal(w.link(), null);
  assert.deepEqual(w.events, [dropRow(CODES.unsupported)]);
});

test('a home that gives this relay no leave to read projects: the link is dropped', async () => {
  const w = world({ answer: (entry) => { throw remoteRelayHttpError(entry, 403, { ok: false, code: CODES.forbidden, error: 'no', permission: 'none', needed: 'read' }); } });
  await w.create();
  await w.settled;
  assert.equal(w.link(), null);
  assert.deepEqual(w.events, [dropRow(CODES.forbidden)]);
});

// ─── What the home's answer cannot do ────────────────────────────────────────

test('an answer for another project never re-links the session: the link is dropped, not moved', async () => {
  const w = world({ answer: () => ({ ...viewOf({ id: 'prj_other01', key: 'other' }), milestones: [{ slices: [{ id: SLICE, key: 's1' }] }] }) });
  await w.create();
  await w.settled;
  assert.equal(w.link(), null);
  assert.deepEqual(w.events, [dropRow(E.notFound)]);
});

test('whatever the home answers, the session carries the inherited link or none', async () => {
  const other = { homeRelayId: THIRD, projectId: 'prj_other01', sliceId: 'slc_other01' };
  const answers = [
    () => ({ ...viewOf(), ref: other, homeRelayId: THIRD, projectRef: other }),
    () => ({ ok: true, project: { id: PROJECT, key: 'alpha', state: 'active', homeRelayId: THIRD }, milestones: [{ slices: [{ id: SLICE, key: 's1' }, { id: 'slc_other01', key: 's2' }] }] }),
    (entry) => { throw remoteRelayHttpError(entry, 409, { ok: false, code: E.moved, error: 'moved', details: other }); },
    () => null,
    () => 'not an answer',
  ];
  for (const answer of answers) {
    const w = world({ answer });
    await w.create();
    await w.settled;
    const link = w.link();
    if (link) {
      assert.equal(link.homeRelayId, HOME);
      assert.equal(link.projectId, PROJECT);
      assert.equal(link.sliceId, SLICE);
    }
    assert.deepEqual(w.calls.filter((call) => call.relayId !== HOME), []);
  }
});

// ─── A dropped link leaves nothing behind ────────────────────────────────────

function turnRow(db, conversationId, turnId, inputTokens = 10) {
  db.prepare(`INSERT INTO turn_token_usage (conversation_id, turn_id, run_id, model, provider, at, day, input_tokens, updated_at)
    VALUES (?, ?, '', 'model-one', 'claude', ?, '2026-12-01', ?, ?)`).run(conversationId, turnId, AT, inputTokens, AT);
}
const report = (conversationId, turnId, inputTokens) => ({
  conversationId, turnId, runId: '', model: 'model-one', provider: 'claude', billing: '', at: AT, day: '2026-12-01', inputTokens,
});
const filedUnder = (db) => db.prepare(`SELECT turn_id AS turn, input_tokens AS input FROM ${PROJECT_USAGE_TURNS_TABLE} WHERE home_relay_id = ? AND project_id = ? ORDER BY turn_id`).all(HOME, PROJECT);

const pausedView = () => viewOf({ state: 'paused', pausedUntil: '2027-01-15T00:00:00Z' });
const waitingRow = () => ({
  conversationId: CHILD,
  deliveryId: `session-link-wait:${CHILD}`,
  relay: { id: HOME, name: 'relay A' },
  detail: { projectId: PROJECT, projectKey: 'alpha', rows: [{ action: 'session_link', sessionId: CHILD, sliceId: SLICE, outcome: 'waiting', code: E.paused }] },
});
// An owner's card the test answers.
function card() {
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  return { approve: () => answered, answer };
}

// A turn of `session` as the relay records it: its own usage row, then the filing.
function runTurn(w, session, turnId, inputTokens = 10) {
  turnRow(w.db, session, turnId, inputTokens);
  return w.booking.book(report(session, turnId, inputTokens));
}
// Until no settle runs any more.
const idle = async (w) => { do { await turns(); } while (w.gate.runningForTests() > 0); };
const ownUsage = (db, session = CHILD) => db.prepare('SELECT turn_id AS turn, input_tokens AS input FROM turn_token_usage WHERE conversation_id = ? ORDER BY turn_id').all(session);
// What a pull answers of the project: its token rows and the sessions it names.
const pulled = (w) => {
  const part = w.pull();
  return { rows: part.rows.map((row) => [row.sliceId, row.inputTokens]), sessions: (part.sessions || []).map((row) => row.conversationId) };
};
const sentUsage = (w) => w.snapshots().map((call) => call.body[USAGE_SNAPSHOT_FIELD].usage.rows.map((row) => [row.sliceId, row.inputTokens]));

test('until the home answered, the new session\'s turns are filed here and held: no pull and no snapshot of any session counts them or names it', async () => {
  const w = world({ identity: offline });
  await w.create();
  await w.settled;
  assert.equal(runTurn(w, CHILD, 'turn-child', 10), true);
  assert.equal(runTurn(w, MAKER, 'turn-maker', 7), true);
  assert.deepEqual(w.woken, [], 'told after the booking, not inside it');
  await idle(w);
  assert.deepEqual(w.woken, [CHILD]);
  assert.deepEqual(filedUnder(w.db), [{ turn: 'turn-child', input: 10 }, { turn: 'turn-maker', input: 7 }]);
  // The home's pull: the creator's turn alone.
  assert.deepEqual(pulled(w), { rows: [[SLICE, 7]], sessions: [MAKER] });
  await idle(w);
  // The home is back. The creator's own project call settles nothing of the
  // other session and carries a snapshot: the creator's turn alone.
  w.identity = () => ({ remoteRelays: { projects: 1 } });
  const read = await w.call('read_project', { project: PROJECT }, MAKER);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(sentUsage(w), [[[SLICE, 7]]]);
  assert.ok(!JSON.stringify(w.calls).includes(CHILD), 'the pending session is named in no request');
  assert.deepEqual(w.link(), PENDING);

  // Checked: the held row is released, to the pull and to the next snapshot.
  assert.equal((await w.call()).status, 200);
  assert.deepEqual(w.link(), INHERITED);
  assert.deepEqual(sentUsage(w).at(-1), [[SLICE, 17]]);
  assert.deepEqual(pulled(w), { rows: [[SLICE, 17]], sessions: [CHILD, MAKER] });
  // A later turn is filed and counted as any linked session's, and wakes nothing.
  assert.equal(runTurn(w, CHILD, 'turn-child-2', 5), true);
  await idle(w);
  assert.deepEqual(w.woken, [CHILD]);
  assert.deepEqual(pulled(w).rows, [[SLICE, 22]]);
});

test('the home is offline at the create and the session makes no project call: once the home is back, its pull settles the link and the next pull carries the rows', async () => {
  const w = world({ identity: offline });
  await w.create();
  await w.settled;
  assert.deepEqual(w.link(), PENDING);
  w.woken.length = 0;
  assert.equal(runTurn(w, CHILD, 'turn-1', 10), true);
  assert.equal(runTurn(w, CHILD, 'turn-2', 20), true);
  // Each turn asked the home again, with nobody waiting; it is still offline.
  await idle(w);
  assert.deepEqual(w.woken, [CHILD, CHILD]);
  assert.deepEqual(w.link(), PENDING);
  assert.deepEqual(w.asked(), []);
  assert.deepEqual([w.cards, w.events], [[], []]);

  // The home is back and pulls: this answer still holds the rows, and the link is settled with it.
  w.identity = () => ({ remoteRelays: { projects: 1 } });
  assert.deepEqual(pulled(w), { rows: [], sessions: [] });
  await idle(w);
  assert.deepEqual(w.link(), INHERITED);
  assert.equal(w.asked().length, 1);
  assert.equal(USAGE_SNAPSHOT_FIELD in w.asked()[0].body, false);
  // The next pull carries both turns, and names the session.
  assert.deepEqual(pulled(w), { rows: [[SLICE, 30]], sessions: [CHILD] });
  assert.deepEqual([w.cards, w.events], [[], []]);
  assert.equal(w.gate.runningForTests(), 0);
});

test('the same with the session archived in between: the pull settles its link, its rows arrive, and nothing else of the archived session changes', async () => {
  const w = world({ identity: offline });
  await w.create();
  await w.settled;
  assert.equal(runTurn(w, CHILD, 'turn-1', 10), true);
  await idle(w);
  w.db.prepare("UPDATE conversations SET archived = 1, updated_at = '2026-12-02T00:00:00.000Z' WHERE id = ?").run(CHILD);
  const rowOf = () => {
    const { project_ref_json: _ref, ...rest } = w.db.prepare('SELECT * FROM conversations WHERE id = ?').get(CHILD);
    return rest;
  };
  const before = rowOf();
  assert.deepEqual(w.refs.pendingInherited({ homeRelayId: HOME, projectId: PROJECT }), [CHILD]);

  w.identity = () => ({ remoteRelays: { projects: 1 } });
  assert.deepEqual(pulled(w).rows, []);
  await idle(w);
  assert.deepEqual(w.link(), INHERITED);
  assert.deepEqual(rowOf(), before);
  assert.equal(before.archived, 1);
  assert.deepEqual(pulled(w), { rows: [[SLICE, 10]], sessions: [CHILD] });
  assert.deepEqual(w.refs.pendingInherited({ homeRelayId: HOME, projectId: PROJECT }), []);
  // A pull for another project, or of another relay, wakes nothing.
  const other = world({ identity: offline });
  await other.create();
  await other.settled;
  other.identity = () => ({ remoteRelays: { projects: 1 } });
  const asked = other.calls.length;
  other.gate.wakeHome({ homeRelayId: HOME, projectId: 'prj_other01' });
  other.gate.wakeHome({ homeRelayId: THIRD, projectId: PROJECT });
  other.gate.wakeHome({});
  await idle(other);
  assert.deepEqual(other.link(), PENDING);
  assert.equal(other.calls.length, asked);
});

test('more than 2000 turn rows held under a pending link are all released once it is checked', async () => {
  const w = world({ identity: offline });
  await w.create();
  await w.settled;
  const TURNS = 2105;
  w.db.transaction(() => {
    for (let i = 0; i < TURNS; i += 1) assert.equal(runTurn(w, CHILD, `turn-${String(i).padStart(5, '0')}`, 1), true);
  })();
  assert.equal(filedUnder(w.db).length, TURNS);
  assert.deepEqual(pulled(w).rows, []);
  await idle(w);
  assert.deepEqual(w.link(), PENDING);

  w.identity = () => ({ remoteRelays: { projects: 1 } });
  const read = await w.call();
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(w.link(), INHERITED);
  // The call's snapshot and the home's pull both count every turn.
  assert.deepEqual(sentUsage(w), [[[SLICE, TURNS]]]);
  const part = w.pull();
  assert.deepEqual(part.rows.map((row) => [row.sliceId, row.inputTokens]), [[SLICE, TURNS]]);
  assert.deepEqual(part.weekTurns.map((row) => row.turns), [TURNS]);
});

test('repeated turns of a session whose home is paused raise no card and tell nobody; its next project call raises the one card', async () => {
  const owners = card();
  const w = world({ identity: offline, answer: pausedView, approve: owners.approve, timeoutMs: 20 });
  await w.create();
  await w.settled;
  w.identity = () => ({ remoteRelays: { projects: 1 } });
  for (let i = 0; i < 4; i += 1) {
    assert.equal(runTurn(w, CHILD, `turn-${i}`, 10), true);
    await idle(w);
  }
  // Each turn asked the home once, with nobody waiting: no card, no event, still pending.
  assert.equal(w.asked().length, 4);
  assert.deepEqual([w.cards, w.events], [[], []]);
  assert.deepEqual(w.link(), PENDING);
  assert.equal(w.gate.runningForTests(), 0);
  // Turns filed while one settle runs start no second one.
  const slow = held(pausedView);
  await slow.create();
  for (let i = 0; i < 3; i += 1) runTurn(slow, CHILD, `turn-${i}`, 10);
  slow.pull();
  await turns();
  assert.equal(slow.gate.runningForTests(), 1);
  assert.equal(slow.calls.filter((call) => call.path === IDENTITY_PATH).length, 1);

  // The pull does the same: no card.
  assert.deepEqual(pulled(w).rows, []);
  await idle(w);
  assert.equal(w.asked().length, 5);
  assert.deepEqual([w.cards, w.events], [[], []]);
  // A call of the session: one card on its own turn; more turns and calls meanwhile add none.
  const first = await w.call();
  assert.equal(first.status, 409, JSON.stringify(first.body));
  assert.equal(first.body.details.waiting, true);
  assert.equal(w.cards.length, 1);
  assert.equal(w.cards[0].conversationId, CHILD);
  runTurn(w, CHILD, 'turn-more', 10);
  await turns();
  assert.equal((await w.call()).status, 409);
  assert.equal(w.cards.length, 1);
  assert.deepEqual(w.events, [waitingRow()]);
  assert.deepEqual(w.snapshots(), []);
  owners.answer(true);
  await idle(w);
  assert.deepEqual(w.link(), INHERITED);
  assert.deepEqual(pulled(w).rows, [[SLICE, 50]]);
});

test('a call that joins a settle nobody waited on asks the owner itself when the home answers paused', async () => {
  const w = held(pausedView, { approve: true });
  w.refs.writeChecked(CHILD, PENDING);
  w.gate.wake(CHILD);
  const reading = w.call();
  await turns();
  assert.deepEqual(w.cards, []);
  w.release();
  const out = await reading;
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(w.cards.length, 1);
  assert.equal(w.cards[0].conversationId, CHILD);
  assert.deepEqual(w.link(), INHERITED);
});

// A Deny, and every answer or state of the home that drops the link: the options of the world, and the code the session is told.
const DROP_CASES = [
  ['the owner denies', { answer: pausedView, approve: false }, E.paused],
  ['no running turn', { answer: pausedView, approve: { approved: false, code: CODES.noTurn } }, E.paused],
  ['archived', { answer: () => viewOf({ archived: true }) }, E.archived],
  ['unknown project', { answer: refused(404, E.notFound) }, E.notFound],
  ['deleted', { answer: refused(410, E.deleted) }, E.deleted],
  ['slice gone', { answer: () => ({ ...viewOf(), milestones: [{ slices: [{ id: 'slc_other01', key: 's9' }] }] }) }, E.sliceNotFound],
  ['no tracker', { identity: () => ({ remoteRelays: {} }) }, CODES.unsupported],
  ['no leave to read', { answer: (entry) => { throw remoteRelayHttpError(entry, 403, { ok: false, code: CODES.forbidden, error: 'no', permission: 'none', needed: 'read' }); } }, CODES.forbidden],
  ['not paired', { entries: [{ id: 'r-c', relayId: THIRD, name: 'relay C', url: 'https://relay-c.example.test', permission: 'full' }] }, CODES.unknown],
];

test('a Deny and each drop: the filings go and nothing of them is ever sent; the turns\' own usage rows stay as they were, under no project', async () => {
  for (const [name, options, code] of DROP_CASES) {
    // The home answers only after the session ran two turns.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const w = world(options);
    const settleRef = w.projectTool.settleSessionRef;
    w.projectTool.settleSessionRef = async (input) => { await gate; return settleRef(input); };
    await w.create();
    assert.equal(runTurn(w, CHILD, 'turn-1', 10), true, name);
    assert.equal(runTurn(w, CHILD, 'turn-2', 20), true, name);
    assert.equal(runTurn(w, MAKER, 'turn-maker', 7), true, name);
    const full = w.db.prepare('SELECT * FROM turn_token_usage WHERE conversation_id = ? ORDER BY turn_id').all(CHILD);
    assert.deepEqual(ownUsage(w.db), [{ turn: 'turn-1', input: 10 }, { turn: 'turn-2', input: 20 }], name);
    assert.deepEqual(pulled(w), { rows: [[SLICE, 7]], sessions: [MAKER] }, name);
    assert.deepEqual(w.calls, [], name);

    release();
    await w.settled;
    assert.equal(w.link(), null, name);
    assert.equal(w.events.at(-1).detail.rows[0].code, code, name);
    // The home's side: nothing of the session in a pull or in a snapshot, before or after.
    assert.deepEqual(pulled(w), { rows: [[SLICE, 7]], sessions: [MAKER] }, name);
    if (w.entries.some((entry) => entry.relayId === HOME)) await w.call('read_project', { project: PROJECT }, MAKER);
    for (const sent of sentUsage(w)) assert.deepEqual(sent, [[SLICE, 7]], name);
    // This relay's side: the turns' own usage rows are untouched, and no filing ties them to the project.
    assert.deepEqual(w.db.prepare('SELECT * FROM turn_token_usage WHERE conversation_id = ? ORDER BY turn_id').all(CHILD), full, name);
    assert.deepEqual(filedUnder(w.db), [{ turn: 'turn-maker', input: 7 }], name);
    assert.equal(w.db.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_USAGE_TURNS_TABLE}`).get().n, 1, name);
    assert.equal(w.db.prepare('SELECT project_ref_json AS ref FROM conversations WHERE id = ?').get(CHILD).ref, null, name);
    // A later report of a dropped turn and a new turn are this relay's own usage, filed under no project.
    assert.equal(w.booking.book(report(CHILD, 'turn-1', 50)), false, name);
    assert.equal(runTurn(w, CHILD, 'turn-3', 5), false, name);
    assert.equal(ownUsage(w.db).length, 3, name);
    assert.deepEqual(filedUnder(w.db), [{ turn: 'turn-maker', input: 7 }], name);
    assert.deepEqual(pulled(w), { rows: [[SLICE, 7]], sessions: [MAKER] }, name);
  }
});

// What a drop does to each table, for a Deny and every drop code:
// - turn_token_usage (the turns' own usage records): nothing; the rows are
//   the same before and after, and so are this relay's local usage totals;
// - project_usage_turns (the turns' booking under the project): the dropped
//   session's rows under that project are deleted, no other row;
// - project_filings (the cards' filing under the project): the dropped
//   session's rows under that project are deleted, no other row; the cards
//   themselves (relay_asks) stay;
// - conversations: the session's link is taken away, nothing else of the row.
// And what the home is answered on its pull, the whole answer: nothing of
// the session before the drop or after it.
test('a drop leaves this relay\'s local usage as it was (turn_token_usage rows and the local totals, for a Deny and every drop code), deletes only the dropped session\'s booking and card filings under that project, and the home\'s pull names nothing of the session before or after', async () => {
  for (const [name, options, code] of DROP_CASES) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const w = world(options);
    const settleRef = w.projectTool.settleSessionRef;
    w.projectTool.settleSessionRef = async (input) => { await gate; return settleRef(input); };
    await w.create();
    w.db.prepare("UPDATE conversations SET title = 'Helper' WHERE id = ?").run(CHILD);
    const card = (id, session) => w.db.prepare(`INSERT INTO relay_asks (id, relay_id, conversation_id, question, created_at, updated_at) VALUES (?, 'self', ?, 'Which colour?', ?, ?)`).run(id, session, AT, AT);
    card('ask_child01', CHILD);
    card('ask_maker01', MAKER);
    runTurn(w, CHILD, 'turn-1', 10);
    runTurn(w, CHILD, 'turn-2', 20);
    runTurn(w, MAKER, 'turn-maker', 7);

    const all = (table, order) => w.db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();
    const tokens = createTokenUsageService({ db: w.db, now: () => NOW, timeZone: 'UTC', logger: quiet });
    const local = () => ({
      rows: all('turn_token_usage', 'conversation_id, turn_id, run_id, model'),
      totals: tokens.readPeriods({ provider: 'claude', now: NOW }),
      session: tokens.readConversation(CHILD),
      maker: tokens.readConversation(MAKER),
    });
    const filings = createProjectFilings({ db: w.db, selfRelayId: () => SELF });
    const handlers = createProjectActivityHandlers({ parts: { filings: () => filings, usage: () => w.remoteUsage, database: () => w.db }, logger: quiet });
    // The home's pull, as the peer handler answers it.
    const answer = () => handlers[PROJECT_ACTIVITY_ACTION]({ relayId: HOME, body: { args: { projectId: PROJECT, homeRelayId: HOME } } });
    const shown = async (when) => {
      const body = await answer();
      assert.deepEqual(body.sessions.map((row) => row.id), [MAKER], `${name}, ${when}`);
      assert.deepEqual(body.cards.map((row) => [row.id, row.conversationId]), [['ask_maker01', MAKER]], `${name}, ${when}`);
      assert.deepEqual(body.usage.rows.map((row) => [row.sliceId, row.inputTokens]), [[SLICE, 7]], `${name}, ${when}`);
      assert.deepEqual((body.usage.sessions || []).map((row) => row.conversationId), [MAKER], `${name}, ${when}`);
      assert.equal(body.usageLinks, undefined, `${name}, ${when}`);
      for (const word of [CHILD, 'Helper', 'ask_child01']) assert.ok(!JSON.stringify(body).includes(word), `${name}, ${when}: the answer carries ${word}`);
    };

    const before = local();
    assert.equal(before.rows.length, 3, name);
    assert.equal(before.rows.filter((row) => row.conversation_id === CHILD).reduce((sum, row) => sum + row.input_tokens, 0), 30, name);
    const conversation = () => {
      const { project_ref_json: _ref, ...rest } = w.db.prepare('SELECT * FROM conversations WHERE id = ?').get(CHILD);
      return rest;
    };
    const row = conversation();
    const asks = all('relay_asks', 'id');
    assert.equal(all(PROJECT_USAGE_TURNS_TABLE, 'turn_id').length, 3, name);
    assert.deepEqual(all('project_filings', 'card_id').map((filing) => filing.card_id), ['ask_child01', 'ask_maker01'], name);
    await shown('while pending');

    release();
    await w.settled;
    assert.equal(w.link(), null, name);
    assert.equal(w.events.at(-1).detail.rows[0].code, code, name);
    // turn_token_usage and the local totals: the same.
    assert.deepEqual(local(), before, name);
    // project_usage_turns and project_filings: the other session's rows only.
    assert.deepEqual(all(PROJECT_USAGE_TURNS_TABLE, 'turn_id').map((turn) => turn.turn_id), ['turn-maker'], name);
    assert.deepEqual(all('project_filings', 'card_id').map((filing) => [filing.card_id, filing.conversation_id]), [['ask_maker01', MAKER]], name);
    // The cards and the session's row: as they were, the link aside.
    assert.deepEqual(all('relay_asks', 'id'), asks, name);
    assert.deepEqual(conversation(), row, name);
    await shown('after the drop');
    await shown('on the next pull');
  }
});

// ─── The settle and a session that changed meanwhile ─────────────────────────

// The home answers only when the test lets it.
function held(answer, options = {}) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const w = world({ ...options, answer: async (entry, body) => { await gate; return answer(entry, body); } });
  w.release = release;
  return w;
}

test('a link cleared while the home was asked is not set again, whatever it answers', async () => {
  for (const answer of [() => viewOf(), offline, () => viewOf({ archived: true }), () => viewOf({ state: 'paused' })]) {
    const w = held(answer);
    await w.create();
    w.refs.write(CHILD, null);
    w.release();
    await w.settled;
    assert.equal(w.link(), null);
    assert.deepEqual(w.events, []);
  }
});

test('a session archived meanwhile: an answer that checks the link takes its marks off and no more; one that is no answer changes nothing; a deleted one gets no link back', async () => {
  const pending = held(offline);
  await pending.create();
  pending.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(CHILD);
  pending.release();
  await pending.settled;
  assert.deepEqual(pending.link(), PENDING);

  const checked = held(() => viewOf());
  await checked.create();
  checked.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(CHILD);
  const { project_ref_json: _before, ...before } = checked.db.prepare('SELECT * FROM conversations WHERE id = ?').get(CHILD);
  checked.release();
  await checked.settled;
  assert.deepEqual(checked.link(), INHERITED);
  const { project_ref_json: _after, ...after } = checked.db.prepare('SELECT * FROM conversations WHERE id = ?').get(CHILD);
  assert.deepEqual(after, before);
  assert.deepEqual([checked.cards, checked.events], [[], []]);

  const deleted = held(offline);
  await deleted.create();
  deleted.db.prepare('DELETE FROM conversations WHERE id = ?').run(CHILD);
  deleted.release();
  await deleted.settled;
  assert.equal(deleted.db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE id = ?').get(CHILD).n, 0);
  assert.deepEqual(deleted.events, []);

  // A refused link still comes off an archived session: a drop adds nothing.
  const dropped = held(() => viewOf({ archived: true }));
  await dropped.create();
  dropped.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(CHILD);
  dropped.release();
  await dropped.settled;
  assert.equal(dropped.link(), null);
});

test('an answer that leaves the link unchecked never marks a link again that was checked meanwhile', async () => {
  const w = held(offline);
  await w.create();
  // Checked on another way while the settle's request was open.
  w.refs.write(CHILD, INHERITED);
  w.release();
  await w.settled;
  assert.deepEqual(w.link(), INHERITED);
  assert.equal(w.refs.settleInherited(CHILD, INHERITED, 'unchecked'), false);
  assert.deepEqual(w.link(), INHERITED);
  assert.deepEqual(w.events, []);
});

// ─── The home's identity answers, its project read does not ──────────────────

test('through the create: the identity answers and the project read is offline or never ends: the link stays pending, no event, no card', async () => {
  const down = world({ answer: offline });
  await down.create();
  await down.settled;
  assert.equal(down.calls.filter((call) => call.path === IDENTITY_PATH).length, 1);
  assert.equal(down.asked().length, 1);
  assert.deepEqual(down.link(), PENDING);
  assert.deepEqual([down.events, down.cards], [[], []]);

  // The read hangs; the request's own timeout ends it as offline.
  let fail;
  const hung = new Promise((_resolve, reject) => { fail = reject; });
  const slow = world({ answer: () => hung });
  await slow.create();
  await turns(20);
  assert.equal(slow.asked().length, 1);
  assert.deepEqual(slow.link(), PENDING);
  assert.deepEqual([slow.events, slow.cards], [[], []]);
  fail(new RemoteRelayError(CODES.offline, 'the relay did not answer'));
  await slow.settled;
  assert.deepEqual(slow.link(), PENDING);
  assert.deepEqual([slow.events, slow.cards], [[], []]);
  assert.deepEqual(slow.snapshots(), []);
});

test('through the gate: the identity answers and the project read outlasts the call\'s wait or is offline: the call answers offline, the link stays pending, no event, no card', async () => {
  // The wait is shorter than the two requests of a settle: the first answers, the second does not in time.
  let fail;
  const hung = new Promise((_resolve, reject) => { fail = reject; });
  const w = world({ answer: () => hung, timeoutMs: 20 });
  w.refs.writeChecked(CHILD, PENDING);
  const out = await w.call('update_slice', { project: PROJECT, slice: SLICE, state: 'in_progress' });
  assert.equal(out.status, 503, JSON.stringify(out.body));
  assert.equal(out.body.code, CODES.projectHomeOffline);
  assert.equal(out.body.relayCode, CODES.offline);
  assert.deepEqual(w.calls.map((call) => call.path), [IDENTITY_PATH, PEER_PATHS.read_project]);
  assert.deepEqual(w.snapshots(), []);
  assert.deepEqual(w.link(), PENDING);
  assert.deepEqual([w.events, w.cards], [[], []]);
  // The open read ends as offline: still pending, and nobody is told.
  fail(new RemoteRelayError(CODES.offline, 'the relay did not answer'));
  await idle(w);
  assert.deepEqual(w.link(), PENDING);
  assert.deepEqual([w.events, w.cards], [[], []]);

  // The read fails fast as offline.
  const down = world({ answer: offline });
  down.refs.writeChecked(CHILD, PENDING);
  const refusedNow = await down.call();
  assert.equal(refusedNow.status, 503, JSON.stringify(refusedNow.body));
  assert.equal(refusedNow.body.relayCode, CODES.offline);
  assert.deepEqual(down.calls.map((call) => call.path), [IDENTITY_PATH, PEER_PATHS.read_project]);
  assert.deepEqual(down.link(), PENDING);
  assert.deepEqual([down.events, down.cards], [[], []]);
  // The next call settles again, and the home that answers now checks the link.
  down.answer = () => viewOf();
  assert.equal((await down.call()).status, 200);
  assert.deepEqual(down.link(), INHERITED);
});

// ─── This relay's own permission for the home ────────────────────────────────

const homeAt = (permission) => [
  { id: 'r-a', relayId: HOME, name: 'relay A', url: 'https://relay-a.example.test', permission },
  { id: 'r-c', relayId: THIRD, name: 'relay C', url: 'https://relay-c.example.test', permission: 'full' },
];

test('this relay\'s permission for the home covers the settle\'s read at every level a pairing stores', async () => {
  // read_project needs "read", the lowest of the three levels. A stored value
  // that is no level counts as the contract's default for every call
  // (normalizeRemoteRelayPermission in shared/remote-relay-contract.mjs), so here too.
  assert.deepEqual(REMOTE_RELAY_PERMISSIONS, ['read', 'prompt', 'full']);
  assert.equal(remoteRelayActionPermission('read_project'), 'read');
  for (const unknown of ['none', '']) {
    assert.equal(normalizeRemoteRelayPermission(unknown), REMOTE_RELAY_DEFAULT_PERMISSION);
    assert.equal(remoteRelayPermissionAllows(unknown, 'read_project'), true);
    assert.equal(remoteRelayPermissionAllows(unknown, 'update_project'), remoteRelayPermissionAllows(REMOTE_RELAY_DEFAULT_PERMISSION, 'update_project'));
  }
  for (const permission of ['read', 'prompt', 'full', 'none', '']) {
    const w = world({ entries: homeAt(permission) });
    await w.create();
    await w.settled;
    assert.deepEqual(w.link(), INHERITED, permission);
    assert.equal(w.asked().length, 1, permission);
  }
});

test('a call this relay\'s permission for the home does not cover is refused before the settle and before any request: the link stays pending', async () => {
  const w = world({ entries: homeAt('read') });
  w.refs.writeChecked(CHILD, PENDING);
  const out = await w.call('update_slice', { project: PROJECT, slice: SLICE, state: 'in_progress' });
  assert.equal(out.status, 403, JSON.stringify(out.body));
  assert.equal(out.body.code, CODES.forbidden);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.link(), PENDING);
  assert.deepEqual([w.events, w.cards], [[], []]);
  assert.equal(w.gate.runningForTests(), 0);
});

test('a session linked to another project meanwhile keeps that link, and nobody is told of a drop', async () => {
  const other = { homeRelayId: HOME, projectId: 'prj_other01', sliceId: null };
  const w = held(() => viewOf({ archived: true }));
  await w.create();
  w.refs.write(CHILD, other);
  w.release();
  await w.settled;
  assert.deepEqual(w.link(), other);
  assert.deepEqual(w.events, []);
});

test('a link checked or set again while the home was asked is live when the drop arrives: it stays, with its turns\' filings and its card\'s, and nobody is told', async () => {
  const again = [
    ['checked on another way', (w) => w.refs.write(CHILD, INHERITED)],
    ['cleared and set again to the same project', (w) => { w.refs.write(CHILD, null); w.refs.write(CHILD, INHERITED); }],
    ['set again by a call that names the same project, unchecked', (w) => w.refs.write(CHILD, { ...INHERITED, unverified: true })],
  ];
  for (const [name, change] of again) {
    for (const [answer, approve] of [[() => viewOf({ archived: true }), true], [refused(404, E.notFound), true], [pausedView, false]]) {
      const w = held(answer, { approve });
      await w.create();
      runTurn(w, CHILD, 'turn-1', 10);
      w.db.prepare("INSERT INTO relay_asks (id, relay_id, conversation_id, question, created_at, updated_at) VALUES ('ask_child01', 'self', ?, 'Which colour?', ?, ?)").run(CHILD, AT, AT);
      const filings = () => w.db.prepare('SELECT * FROM project_filings ORDER BY card_id').all();
      const cards = filings();
      assert.equal(cards.length, 1, name);
      change(w);
      const link = w.link();
      w.release();
      await w.settled;
      await idle(w);
      assert.deepEqual(w.link(), link, name);
      // Part one, the usage: the turn stays filed under the project. Part two, the filings: the card's row stays.
      assert.deepEqual(filedUnder(w.db), [{ turn: 'turn-1', input: 10 }], name);
      assert.deepEqual(filings(), cards, name);
      assert.deepEqual(ownUsage(w.db), [{ turn: 'turn-1', input: 10 }], name);
      assert.deepEqual(w.events, [], name);
      // The same asked of the store itself.
      assert.equal(w.refs.settleInherited(CHILD, INHERITED, 'drop'), false, name);
      assert.deepEqual([w.link(), filedUnder(w.db), filings()], [link, [{ turn: 'turn-1', input: 10 }], cards], name);
    }
  }
});

test('a failing settle never rejects: the link stays unchecked', async () => {
  const w = world();
  w.projectTool.settleSessionRef = async () => { throw new Error('broken'); };
  await w.create();
  await w.settled;
  assert.deepEqual(w.link(), PENDING);
});

// ─── A project call through a link the home has not answered for ─────────────

test('the owner denies, or no turn is there to ask on: no project call and no usage of the session reaches the home, and the call is refused with the code', async () => {
  for (const approve of [false, { approved: false, code: CODES.noTurn }]) {
    for (const [action, args] of [['read_project', { project: PROJECT }], ['next_slice', { project: PROJECT }], ['update_slice', { project: PROJECT, slice: SLICE, state: 'in_progress' }]]) {
      const w = world({ answer: pausedView, approve });
      await w.create();
      assert.equal(runTurn(w, CHILD, 'turn-child', 10), true);
      const out = await w.call(action, args);
      assert.equal(out.status, 409, `${action}: ${JSON.stringify(out.body)}`);
      assert.equal(out.body.code, E.paused);
      assert.deepEqual(out.body.details, { projectId: PROJECT, linkDropped: true });
      assert.match(out.body.error, /The owner refused this session's link to the paused project "alpha": the link was dropped/);
      assert.doesNotMatch(out.body.error, /No session was created/);
      assert.equal(w.link(), null);
      // The home saw the settle's one question, nothing of the call, and no usage.
      assert.deepEqual(w.calls.filter((call) => call.method === 'POST').map((call) => call.path), [PEER_PATHS.read_project], action);
      assert.deepEqual(w.snapshots(), []);
      assert.deepEqual(filedUnder(w.db), []);
      assert.deepEqual(ownUsage(w.db), [{ turn: 'turn-child', input: 10 }]);
      const expected = dropRow(E.paused);
      expected.detail.projectKey = 'alpha';
      assert.deepEqual(w.events.filter((event) => event.detail.rows[0].outcome === 'refused'), [expected]);
      // Afterwards the session has no project there: locked, and still nothing is sent.
      const again = await w.call(action, args);
      assert.equal(again.status, 403, JSON.stringify(again.body));
      assert.equal(w.calls.filter((call) => call.method === 'POST').length, 1);
      assert.equal(w.cards.length, 1);
    }
  }
});

test('a home that refuses the link (archived): the waiting call is refused with that code and nothing of it is sent', async () => {
  const w = world({ answer: () => viewOf({ archived: true }) });
  await w.create();
  const out = await w.call();
  assert.equal(out.status, 409, JSON.stringify(out.body));
  assert.equal(out.body.code, E.archived);
  assert.equal(out.body.relay, 'relay A');
  assert.deepEqual(out.body.details, { projectId: PROJECT, linkDropped: true });
  assert.equal(w.asked().length, 1);
  assert.equal(w.link(), null);
  assert.deepEqual(w.events, [dropRow(E.archived)]);
});

test('a list through a link the owner denied reads nothing of the home either', async () => {
  const w = world({ answer: pausedView, approve: false });
  await w.create();
  const listed = await w.remote.listAll({ conversationId: CHILD, req: null, signal: null }, 'relay B');
  assert.equal(listed.status, 200);
  const far = listed.body.relays.filter((row) => !row.self);
  assert.deepEqual(far.map((row) => [row.relay, row.unavailable]), [['relay A', 'unavailable']]);
  assert.deepEqual(w.calls.filter((call) => call.path === PEER_PATHS.list_projects), []);
  assert.equal(w.link(), null);
  // And none after the drop: the session has no project there any more.
  const after = await w.remote.listAll({ conversationId: CHILD, req: null, signal: null }, 'relay B');
  assert.deepEqual(after.body.relays.filter((row) => !row.self), []);
  assert.deepEqual(w.calls.filter((call) => call.path === PEER_PATHS.list_projects), []);
});

test('a paused home: the project call waits for the owner\'s card and goes on once the owner allows', async () => {
  const owners = card();
  const w = world({ answer: pausedView, approve: owners.approve });
  await w.create();
  let done = false;
  const reading = w.call().then((out) => { done = true; return out; });
  await turns(20);
  assert.equal(done, false);
  assert.equal(w.asked().length, 1);
  assert.equal(w.cards.length, 1);
  assert.equal(w.cards[0].conversationId, MAKER);
  assert.deepEqual(w.link(), PENDING);
  owners.answer(true);
  const out = await reading;
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(w.asked().length, 2);
  assert.deepEqual(w.link(), INHERITED);
  assert.equal(w.cards.length, 1);
});

test('a home that is not paused: the call waits for the settle\'s answer and no longer', async () => {
  const w = held(() => viewOf());
  await w.create();
  let done = false;
  const reading = w.call().then((out) => { done = true; return out; });
  await turns(20);
  assert.equal(done, false);
  assert.equal(w.asked().length, 1);
  w.release();
  const out = await reading;
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.project.id, PROJECT);
  assert.deepEqual(w.link(), INHERITED);
  assert.deepEqual([w.cards, w.events], [[], []]);
  // A checked link is not settled again: one request more per call.
  assert.equal((await w.call()).status, 200);
  assert.equal(w.asked().length, 3);
  assert.equal(w.gate.runningForTests(), 0);
});

test('a home that does not answer in time: the call answers as for an offline home, the link stays unchecked, and the next call settles it', async () => {
  let fail;
  const hung = new Promise((_resolve, reject) => { fail = reject; });
  const w = world({ identity: () => hung, timeoutMs: 20 });
  await w.create();
  const out = await w.call('update_slice', { project: PROJECT, slice: SLICE, state: 'in_progress' });
  assert.equal(out.status, 503, JSON.stringify(out.body));
  assert.equal(out.body.code, CODES.projectHomeOffline);
  assert.equal(out.body.relayCode, CODES.offline);
  assert.match(out.body.error, /Nothing was sent or changed/);
  assert.deepEqual(w.calls.filter((call) => call.method === 'POST'), []);
  assert.deepEqual(w.link(), PENDING);
  assert.deepEqual(w.events, []);
  // The request ends; the home is back; the next call asks it again and goes on.
  fail(new RemoteRelayError(CODES.offline, 'the relay did not answer'));
  await w.settled;
  assert.deepEqual(w.link(), PENDING);
  w.identity = () => ({ remoteRelays: { projects: 1 } });
  const next = await w.call();
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(w.asked().length, 2);
  assert.deepEqual(w.link(), INHERITED);
});

test('a home that fails fast as offline: the call fails as offline at once, the link stays unchecked, and the next call settles it', async () => {
  const w = world({ identity: offline });
  await w.create();
  const out = await w.call();
  assert.equal(out.status, 503, JSON.stringify(out.body));
  assert.equal(out.body.code, CODES.projectHomeOffline);
  assert.equal(out.body.relayCode, CODES.offline);
  assert.deepEqual(w.asked(), []);
  assert.deepEqual(w.link(), PENDING);
  assert.deepEqual(w.events, []);
  // Each call asks the home again; the one it answers checks the link.
  assert.equal((await w.call()).status, 503);
  w.identity = () => ({ remoteRelays: { projects: 1 } });
  const next = await w.call();
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.deepEqual(w.link(), INHERITED);
  // Archived by then: the call that hears it drops the link, told to the session itself.
  const late = world({ identity: offline });
  await late.create();
  await late.settled;
  late.identity = () => ({ remoteRelays: { projects: 1 } });
  late.answer = () => viewOf({ archived: true });
  const refusedNow = await late.call();
  assert.equal(refusedNow.body.code, E.archived);
  assert.equal(late.link(), null);
  assert.deepEqual(late.events, [dropRow(E.archived, CHILD)]);
});

test('after a restart nothing runs for an unchecked inherited link: its first project call settles it', async () => {
  // The stored mark is all that is left.
  const w = world();
  w.refs.writeChecked(CHILD, PENDING);
  assert.equal(w.gate.runningForTests(), 0);
  assert.deepEqual(w.calls, []);
  const out = await w.call();
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(w.asked().length, 2);
  assert.deepEqual(w.link(), INHERITED);

  // Paused: the card is asked on the session's own turn, and a Deny is told to the session itself.
  const paused = world({ answer: pausedView, approve: false });
  paused.refs.writeChecked(CHILD, PENDING);
  const refusedNow = await paused.call();
  assert.equal(refusedNow.status, 409, JSON.stringify(refusedNow.body));
  assert.deepEqual(refusedNow.body.details, { projectId: PROJECT, linkDropped: true });
  assert.equal(paused.cards.length, 1);
  assert.equal(paused.cards[0].conversationId, CHILD);
  assert.deepEqual(paused.cards[0].pausedProject, { key: 'alpha', pausedUntil: '2027-01-15T00:00:00.000Z', link: CHILD });
  assert.equal(paused.link(), null);
  const expected = dropRow(E.paused, CHILD);
  expected.detail.projectKey = 'alpha';
  assert.deepEqual(paused.events.filter((event) => event.detail.rows[0].outcome === 'refused'), [expected]);
});

test('while the owner\'s card is open: three calls give one card, each answers that the link waits, and the session is told once', async () => {
  const owners = card();
  const w = world({ answer: pausedView, approve: owners.approve, timeoutMs: 20 });
  await w.create();
  for (const [action, args, nothing] of [['read_project', { project: PROJECT }, /Nothing was read/], ['update_slice', { project: PROJECT, slice: SLICE, state: 'in_progress' }, /Nothing was sent or changed/], ['read_project', { project: PROJECT }, /Nothing was read/]]) {
    const out = await w.call(action, args);
    assert.equal(out.status, 409, JSON.stringify(out.body));
    assert.equal(out.body.code, E.paused);
    assert.deepEqual(out.body.details, { key: 'alpha', pausedUntil: '2027-01-15T00:00:00.000Z', waiting: true });
    assert.match(out.body.error, /waits for the owner's answer \(the card is open\)/);
    assert.match(out.body.error, nothing);
  }
  assert.equal(w.cards.length, 1);
  assert.equal(w.asked().length, 1);
  assert.deepEqual(w.snapshots(), []);
  assert.deepEqual(w.link(), PENDING);
  // The waiting state: one line in the waiting session, by the project_outbox event.
  assert.deepEqual(w.events, [waitingRow()]);
  const { relay, detail } = w.events[0];
  const line = formatRelayEventLine({ v: 1, type: 'project_outbox', relay, session: { id: CHILD, title: null }, at: AT, detail });
  assert.equal(line, `[relay event] project_outbox: waiting for the owner of paused project "alpha" (${PROJECT}) on relay "relay A": this session inherited its link to the project, and its project calls wait until the owner answers the card. Nothing is lost; try the call again later.`);
  // The owner allows: the same settle ends, and the next call goes on without another card.
  owners.answer(true);
  await w.settled;
  const out = await w.call();
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(w.cards.length, 1);
  assert.deepEqual(w.events, [waitingRow()]);
});

test('a session whose creator made no call yet is not told that it waits: only a call that waits tells it', async () => {
  const owners = card();
  const w = world({ answer: pausedView, approve: owners.approve });
  await w.create();
  await turns(20);
  assert.equal(w.cards.length, 1);
  assert.deepEqual(w.events, []);
  owners.answer(true);
  await w.settled;
  assert.deepEqual(w.events, []);
});

test('the gate holds only the session with the pending link, and only toward that link\'s home', async () => {
  const w = held(() => viewOf());
  await w.create();
  // The creator's own call does not wait for the new session's settle.
  assert.equal(await w.gate.pass({ conversationId: MAKER }, { relayId: HOME }), null);
  assert.equal(await w.gate.pass({ conversationId: CHILD }, { relayId: THIRD }), null);
  assert.equal(await w.gate.pass({ conversationId: '' }, { relayId: HOME }), null);
  w.release();
  await w.settled;
  assert.equal(await w.gate.pass({ conversationId: CHILD }, { relayId: HOME }), null);
});

// ─── The line the calling session reads ──────────────────────────────────────

test('the dropped link reads as one project_outbox line: the session, the project, the relay and the code', async () => {
  const w = world({ answer: () => viewOf({ archived: true }) });
  await w.create();
  await w.settled;
  const { relay, detail } = w.events[0];
  const line = formatRelayEventLine({ v: 1, type: 'project_outbox', relay, session: { id: MAKER, title: null }, at: AT, detail });
  assert.equal(line, `[relay event] project_outbox: session ${CHILD} inherited this session's link to project ${PROJECT} on relay "relay A", and it was dropped (PROJECT_ARCHIVED): that session goes on without a project, and its usage is not counted under it.`);
});

test('a drop told to the session itself reads as its own line', async () => {
  const w = world({ answer: () => viewOf({ archived: true }) });
  w.refs.writeChecked(CHILD, PENDING);
  await w.call();
  const { relay, detail } = w.events[0];
  const line = formatRelayEventLine({ v: 1, type: 'project_outbox', relay, session: { id: CHILD, title: null }, at: AT, detail });
  assert.equal(line, `[relay event] project_outbox: the link to project ${PROJECT} on relay "relay A" that this session inherited was dropped (PROJECT_ARCHIVED): this session goes on without a project, and its usage is not counted under it.`);
});

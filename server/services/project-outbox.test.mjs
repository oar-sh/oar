import test from 'node:test';
import assert from 'node:assert/strict';

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_PROJECT_OUTBOX_CODES as OUTBOX_CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS as PEER_PATHS,
} from '../../shared/remote-relay-contract.mjs';
import { buildRelayEventMessageText } from '../../shared/relay-events.mjs';
import { schemaDatabase } from './schema-template-test-harness.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createAgentRightsService } from './agent-rights-service.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { PROJECT_OUTBOX_LIMITS, createProjectOutbox, outboxFailure, outboxReason } from './project-outbox.mjs';
import { createProjectParts } from './project-tool.mjs';
import { PROJECTS_WITH_EXTERNAL_EVIDENCE, PROJECTS_WITH_NOTE_REPLAY } from './project-remote.mjs';
import { createRelayEventService } from './relay-event-service.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import { RemoteRelayError, remoteRelayHttpError } from './remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';

// ─── Fixtures: three relays in one process ──────────────────────────────────
//
// tin keeps "quince" (m1: s1 planned, s2 ready), elm keeps "larch" (m1: l1)
// and is where quince moves; oak's sessions call them. A call between relays
// goes through the real dispatcher on both sides. A relay switched off
// refuses the connection; `w.lose` drops the answer after the home acted.

const NAMES = ['tin', 'oak', 'elm'];
const IDS = Object.fromEntries(NAMES.map((name) => [name, `relay-${name}-id`]));
const AT = '2026-12-01T08:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const DAY = 24 * 60 * 60 * 1000;

function addConversation(db, id) {
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, configured_workspace_root_path) VALUES (?, ?, ?, ?, ?)').run(id, id, AT, AT, '/home/dev/work');
}

function sessionToken(conversationId) {
  return tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId });
}

function makeRelay(w, name) {
  const db = schemaDatabase();
  const relay = { name, db, logs: [], rightCards: [], approvals: [], unlocks: new Set(), inbound: true };
  if (name === 'oak') {
    relay.events = createRelayEventService({
      db,
      stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
      relayName: () => 'oak-test',
      now: () => w.clock.now,
      setTimer: () => ({}),
      clearTimer: () => {},
      logger: quiet,
    });
  }
  relay.parts = createProjectParts({
    db,
    selfRelayId: () => IDS[name],
    checker: { async checkCommit() { return { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: AT }; } },
    relayEvents: relay.events || null,
    now: () => w.clock.now,
    logger: quiet,
  });
  const grants = new Set();
  let levels = { ...(w.options.levels?.[name] || {}) };
  const agentRights = createAgentRightsService({
    readLevels: () => levels,
    writeLevels: (next) => { levels = next; },
    repository: {
      hasUnlock: (conversationId, key) => grants.has(`${conversationId}\n${key}`),
      recordUnlock: (conversationId, key) => { grants.add(`${conversationId}\n${key}`); return true; },
      deleteUnlock: (conversationId, key) => grants.delete(`${conversationId}\n${key}`),
    },
    requestApproval: async (request) => {
      relay.rightCards.push(request.agentRight.right);
      return { approved: true, scope: 'once' };
    },
  });
  relay.entries = NAMES.filter((other) => other !== name).map((other) => ({
    id: `r-${other}`, relayId: IDS[other], name: `${other}-test`, url: `https://${other}.example.test`,
    permission: w.options.permissions?.[`${name}>${other}`] || 'full', epoch: 0,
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
    agentRights,
  };
  let uuid = 0;
  relay.dispatcher = createRemoteRelayDispatcher({
    registry: relay.registry,
    client: { request: (entry, method, path, opts = {}) => w.route(name, entry, method, path, opts) },
    localClient: { request: async () => { throw new RemoteRelayError(CODES.offline, 'not part of this test'); } },
    getAgentSessionsSettings: () => ({ enabled: true }),
    repository: {
      hasUnlock: (conversationId, entryId) => relay.unlocks.has(`${conversationId}\n${entryId}`),
      hasContactFrom: () => false,
      getConversationOrigin: () => null,
      listActiveLocalSessions: () => [],
    },
    db,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'planner', provider: 'claude', mode: 'agent', hops: 0, origins: [] }),
    requestApproval: async (request) => { relay.approvals.push(request); return true; },
    now: () => w.clock.now,
    logger: { log: (line) => relay.logs.push(String(line)), warn: (line) => relay.logs.push(String(line)) },
    emitStatusEvent: () => {},
    randomUUID: () => `${name}-write-${++uuid}`,
    projects: relay.parts,
  });
  relay.outbox = relay.parts.outbox();
  // The tests run the sweep themselves.
  relay.outbox.stop();
  relay.unlock = (conversationId, other) => relay.unlocks.add(`${conversationId}\n${relay.entry(other).id}`);
  relay.run = (action, args = {}, { conversationId = 'c-b' } = {}) => relay.dispatcher.dispatch({ conversationId, action, args, req: sessionToken(conversationId) });
  relay.setRef = (conversationId, ref) => db.prepare('UPDATE conversations SET project_ref_json = ? WHERE id = ?')
    .run(JSON.stringify({ setAt: AT, sliceId: null, ...ref }), conversationId);
  relay.ref = (conversationId) => {
    const { setAt: _setAt, ...ref } = JSON.parse(db.prepare('SELECT project_ref_json AS ref FROM conversations WHERE id = ?').get(conversationId).ref);
    return ref;
  };
  relay.rows = () => db.prepare('SELECT * FROM project_outbox ORDER BY seq').all().map((row) => ({
    ...row, body: JSON.parse(row.body_json), outcome: row.outcome_json ? JSON.parse(row.outcome_json) : null,
  }));
  relay.told = (conversationId) => db.prepare(`SELECT * FROM relay_events WHERE type = 'project_outbox' AND watcher_conversation_id = ? ORDER BY id`).all(conversationId)
    .map((row) => JSON.parse(row.payload_json));
  relay.writeIds = () => db.prepare('SELECT write_id FROM project_write_results ORDER BY rowid').all().map((row) => row.write_id);
  relay.history = () => db.prepare('SELECT COUNT(*) AS n FROM project_history').get().n;
  relay.project = (key) => db.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  relay.slice = (projectId, key) => db.prepare('SELECT * FROM project_slices WHERE project_id = ? AND key = ?').get(projectId, key);
  return relay;
}

function world(options = {}) {
  const w = { options, clock: { now: Date.parse('2026-12-01T10:00:00.000Z') }, log: [], offline: new Set(), before: [], after: [] };
  w.route = async (from, entry, method, path, opts) => {
    const to = NAMES.find((name) => IDS[name] === entry?.relayId);
    const record = { from, to, method, path, body: opts.body ?? null };
    w.log.push(record);
    for (const hook of w.before) await hook(record);
    if (!to || w.offline.has(to)) throw new RemoteRelayError(CODES.offline, `relay ${entry?.name} is not reachable (ECONNREFUSED)`, { detail: 'ECONNREFUSED' });
    const target = w[to];
    if (method === 'GET' && path === '/api/relay/identity') return target.registry.selfIdentity();
    const action = Object.keys(PEER_PATHS).find((key) => PEER_PATHS[key] === path);
    if (method !== 'POST' || !action) throw remoteRelayHttpError(entry, 404, { ok: false, error: 'Not found' });
    const calling = target.entry(from);
    const reply = await target.dispatcher.projectPeer({
      action,
      req: tagPrincipal({ headers: {}, body: structuredClone(opts.body ?? {}) }, peerPrincipal(calling)),
      inbound: { inboundEnabled: () => target.inbound },
    });
    for (const hook of w.after) await hook(record, reply);
    if (reply.status !== 200) throw remoteRelayHttpError(entry, reply.status, reply.body);
    return reply.body;
  };
  // The home acted on the write, and its answer never came back.
  w.lose = (path = PEER_PATHS.update_slice) => w.after.push((record) => {
    if (record.path === path) throw new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' });
  });
  for (const name of NAMES) w[name] = makeRelay(w, name);
  const tin = w.tin.parts.service();
  tin.createProject(owner, { key: 'quince', name: 'Quince Orchard' });
  tin.addMilestone(owner, 'quince', { key: 'm1', title: 'Planting' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's1', title: 'Holes' });
  tin.addSlice(owner, 'quince', { milestone: 'm1', key: 's2', title: 'Saplings', state: 'ready' });
  const elm = w.elm.parts.service();
  elm.createProject(owner, { key: 'larch', name: 'Larch Hedge' });
  elm.addMilestone(owner, 'larch', { key: 'm1', title: 'Rows' });
  elm.addSlice(owner, 'larch', { milestone: 'm1', key: 'l1', title: 'Stakes', state: 'ready' });
  for (const id of ['c-b', 'c-other', 'c-none']) addConversation(w.oak.db, id);
  w.quince = w.tin.project('quince');
  w.larch = w.elm.project('larch');
  w.s1 = w.tin.slice(w.quince.id, 's1');
  w.s2 = w.tin.slice(w.quince.id, 's2');
  w.l1 = w.elm.slice(w.larch.id, 'l1');
  w.sent = (filter = {}) => w.log.filter((row) => Object.entries(filter).every(([key, value]) => row[key] === value));
  w.ownQuince = (conversationId = 'c-b') => w.oak.setRef(conversationId, { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
  return w;
}

const PROJECT_TABLES = ['projects', 'project_milestones', 'project_slices', 'project_links', 'project_groups'];

function moveProject(w, key, from, to) {
  const src = w[from].db;
  const project = src.prepare('SELECT * FROM projects WHERE key = ?').get(key);
  const column = (table) => (table === 'projects' ? 'id' : 'project_id');
  for (const table of PROJECT_TABLES) {
    for (const row of src.prepare(`SELECT * FROM ${table} WHERE ${column(table)} = ?`).all(project.id)) {
      const names = Object.keys(row);
      w[to].db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((name) => row[name]));
    }
  }
  src.pragma('foreign_keys = OFF');
  for (const table of [...PROJECT_TABLES, 'project_history', 'project_write_results', 'project_verifications'].reverse()) {
    src.prepare(`DELETE FROM ${table} WHERE ${column(table)} = ?`).run(project.id);
  }
  src.pragma('foreign_keys = ON');
  src.prepare('INSERT INTO project_redirects (id, key, home_relay_id, moved_at) VALUES (?, ?, ?, ?)').run(project.id, project.key, IDS[to], AT);
}

const slice = (w, sliceId, state, extra = {}) => ({ project: w.quince.id, slice: sliceId, state, ...extra });
const oakWrite = (writeId) => `${IDS.oak}:${writeId}.1`;

// A row an older OAR left in oak's outbox for a home that did not answer, as
// it stored it (agent writes wait in no queue now; such rows go out once).
// `sliceRow`: the slice the update names (s1 and s2 are found by id);
// `rights`: those granted when the session made the call. Its write id.
function legacy(w, args, { action = 'update_slice', conversationId = 'c-b', projectId = w.quince.id, home = IDS.tin, sliceRow = null, rights = [], maybeSent = false, writeId = null, extra = {} } = {}) {
  w.legacyCount = (w.legacyCount || 0) + 1;
  const id = writeId || `legacy-write-${w.legacyCount}`;
  const named = sliceRow || [w.s1, w.s2].find((row) => row.id === args.slice) || null;
  w.oak.outbox.enqueue({
    home,
    projectId,
    writeId: id,
    action,
    body: { args, rights, ...extra, ...(named ? { sliceId: named.id, sliceKey: named.key } : {}) },
    maybeSent,
    conversationId,
  });
  return id;
}

// The answer of a write to a home that did not answer: at once, nothing queued.
function assertHomeOffline(answer, { unknown = null } = {}) {
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.projectHomeOffline, JSON.stringify(answer.body));
  assert.equal(answer.body.relayCode, CODES.offline);
  assert.equal(answer.body.status, undefined, 'never queued');
  if (unknown) {
    assert.equal(answer.body.details.outcome, 'unknown');
    assert.equal(answer.body.details.writeId, unknown);
    assert.match(answer.body.error, /did not answer after the write was sent .*its outcome is unknown/);
  } else {
    assert.equal('outcome' in answer.body.details, false, JSON.stringify(answer.body.details));
    assert.equal('writeId' in answer.body.details, false);
  }
}

// The answer of an update_slice that waits for its home: what was queued, by
// ids, keys, the state and its evidence. `unsure`: it may have reached the home.
function assertQueued(answer, queued, { unsure = false, relay = 'tin-test' } = {}) {
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const { writeId, note, ...rest } = answer.body;
  assert.deepEqual(rest, { ok: true, relay, status: 'queued', applied: unsure ? null : false, ...(unsure ? { outcome: 'unknown' } : {}), queued });
  assert.match(writeId, /^oak-write-\d+$/);
  assert.match(note, unsure
    ? /did not answer after this update was sent: it may already be applied there\. It stays queued under the same write id/
    : /did not answer; this update is queued and will be delivered in order when it does\. It has NOT been applied yet/);
  return writeId;
}

// ─── What waits, and what does not ──────────────────────────────────────────

test('an update_slice to a project whose home is off is queued and its answer says so; a read fails; another home answers; the queue lands in order, each once', async () => {
  const w = world();
  w.ownQuince();
  w.oak.unlock('c-b', 'elm');
  w.offline.add('tin');
  w.oak.entry('tin').lastSeenAt = '2026-12-01T09:30:00.000Z';
  const ids = [];
  for (const [args, queued] of [
    [slice(w, w.s1.id, 'in_progress'), { projectId: w.quince.id, sliceId: w.s1.id, state: 'in_progress' }],
    [slice(w, w.s2.id, 'in_progress'), { projectId: w.quince.id, sliceId: w.s2.id, state: 'in_progress' }],
    [slice(w, w.s1.id, 'implemented', { commit: COMMIT, branch: 'feat/holes' }), { projectId: w.quince.id, sliceId: w.s1.id, state: 'implemented', commit: COMMIT, branch: 'feat/holes' }],
  ]) {
    ids.push(assertQueued(await w.oak.run('update_slice', args), queued));
  }
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.home_relay_id, row.project_id, row.conversation_id, row.state, row.maybe_sent]),
    ids.map((id) => [id, IDS.tin, w.quince.id, 'c-b', 'queued', 0]));
  assert.equal(w.sent({ to: 'tin', method: 'POST', path: PEER_PATHS.update_slice }).length, 0, 'nothing left this relay');
  assert.equal(w.oak.rightCards.length, 0);
  // A read alike: nothing was read.
  const read = await w.oak.run('read_project', { project: w.quince.id });
  assert.equal(read.body.code, CODES.projectHomeOffline, JSON.stringify(read.body));
  assert.match(read.body.error, /Nothing was read/);

  // Project Q on elm meanwhile: answered at once.
  const other = await w.oak.run('update_slice', { relay: 'elm-test', project: w.larch.id, slice: 'l1', state: 'in_progress' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(w.elm.slice(w.larch.id, 'l1').state, 'in_progress');

  // tin is back: the three land in the order they were made, each once.
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  assert.deepEqual(w.tin.writeIds(), ids.map(oakWrite));
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied', 'applied']);
  const s1 = w.tin.slice(w.quince.id, 's1');
  assert.deepEqual([s1.state, w.tin.slice(w.quince.id, 's2').state], ['implemented', 'in_progress']);
  const history = w.tin.history();
  await w.oak.outbox.pass();
  assert.equal(w.tin.history(), history, 'a later pass sends nothing again');
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 3);
  assert.deepEqual(w.oak.told('c-b'), [], 'an applied update is not told');
});

test('a queued implemented whose answer is lost lands once: the retry goes under the same write id and makes no duplicate', async () => {
  const w = world();
  w.ownQuince();
  assert.equal((await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress'))).status, 200);
  // The home applies the write, and its answer is lost on both tries.
  w.lose();
  const before = w.tin.history();
  const answer = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented', { commit: COMMIT, branch: 'feat/holes' }));
  const writeId = assertQueued(answer, { projectId: w.quince.id, sliceId: w.s1.id, sliceKey: 's1', state: 'implemented', commit: COMMIT, branch: 'feat/holes' }, { unsure: true });
  const sent = w.sent({ path: PEER_PATHS.update_slice }).slice(1);
  assert.deepEqual(sent.map((row) => row.body.writeId), [writeId, writeId], 'sent again under the same id');
  assert.equal(w.tin.history(), before + 1, 'the home applied it once');
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.state, row.maybe_sent]), [[writeId, 'queued', 1]]);
  // Still no answer: it stays queued. Then the home answers: a duplicate, nothing new.
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['queued']);
  w.after.length = 0;
  await w.oak.outbox.pass();
  const [settled] = w.oak.rows();
  assert.equal(settled.state, 'applied');
  assert.equal(settled.outcome.duplicate, true);
  assert.equal(w.tin.history(), before + 1);
  assert.equal(w.tin.writeIds().filter((id) => id === oakWrite(writeId)).length, 1);
  const s1 = w.tin.slice(w.quince.id, 's1');
  assert.equal(s1.state, 'implemented');
  assert.ok(s1.implemented_json.includes(COMMIT));
  assert.deepEqual(w.oak.told('c-b'), []);
});

test('append_note made while the home is off is queued without its text in the answer and lands once', async () => {
  const w = world();
  w.ownQuince();
  w.offline.add('tin');
  const answer = await w.oak.run('update_slice', { project: w.quince.id, slice: w.s1.id, append_note: 'Dug to the clay layer.' });
  const writeId = assertQueued(answer, { projectId: w.quince.id, sliceId: w.s1.id, appendNote: true });
  assert.ok(!JSON.stringify(answer.body).includes('clay'), 'the note stays out of the answer');
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  await w.oak.outbox.pass();
  assert.deepEqual(w.tin.writeIds(), [oakWrite(writeId)]);
  const notes = w.tin.slice(w.quince.id, 's1').notes_md;
  assert.equal(notes.split('Dug to the clay layer.').length, 2, notes);
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied']);
});

// ─── A queued note with a state change, to a home on an older OAR ───────────

// tin announces tracker level `level`; `dropsNotes`: it runs an OAR that
// knows no append_note and drops it unseen (an update with nothing else then
// has nothing to do there).
function homeAt(w, level, { dropsNotes = false } = {}) {
  const identity = w.tin.registry.selfIdentity();
  w.tin.registry.selfIdentity = () => ({ ...identity, remoteRelays: { ...identity.remoteRelays, projects: level } });
  if (dropsNotes) {
    w.before.push((record) => {
      if (record.to === 'tin' && record.path === PEER_PATHS.update_slice && record.body?.args) delete record.body.args.append_note;
    });
  }
}

const noteWrites = (w) => w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).map((row) => row.body);
const noteCount = (w, words) => w.tin.slice(w.quince.id, 's1').notes_md.split(words).length - 1;

test('a queued state change with a note, to a home that drops notes: the state lands, the note is told once by code as not applied, nothing goes twice', async () => {
  const w = world();
  homeAt(w, 2, { dropsNotes: true });
  w.ownQuince();
  w.offline.add('tin');
  const writeId = assertQueued(await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress', { append_note: 'Dug the first row.' })),
    { projectId: w.quince.id, sliceId: w.s1.id, state: 'in_progress', appendNote: true });
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  await w.oak.outbox.pass();
  // The state alone under the row's id, then the note alone by slice id.
  assert.deepEqual(noteWrites(w).map((body) => [body.writeId, Object.keys(body.args).sort().join(',')]),
    [[writeId, 'project,slice,state'], [`${writeId}:note`, 'project,slice']]);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'in_progress');
  const [row] = w.oak.rows();
  assert.equal(row.state, 'refused');
  assert.equal(row.outcome.code, OUTBOX_CODES.noteNotApplied);
  assert.deepEqual(row.outcome.done.map((step) => step.step), ['state']);
  const told = w.oak.told('c-b');
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((entry) => [entry.writeId, entry.sliceId, entry.state, entry.outcome, entry.code]),
    [[writeId, w.s1.id, 'in_progress', 'refused', OUTBOX_CODES.noteNotApplied]]);
  assert.match(told[0].detail.rows[0].reason, /older OAR that takes no appended note: the note was not added \(any state change in the same update was\)/);
  assert.ok(!JSON.stringify(told).includes('first row'), 'the note stays out of what is told');
  await w.oak.outbox.pass();
  assert.equal(noteWrites(w).length, 2, 'a later pass sends nothing again');
  assert.equal(w.oak.told('c-b').length, 1);
});

test('a queued note alone, to a home that drops notes, is refused and told once by code as not applied', async () => {
  const w = world();
  homeAt(w, 2, { dropsNotes: true });
  w.ownQuince();
  const writeId = legacy(w, { project: w.quince.id, slice: w.s1.id, append_note: 'Checked the drainage.' });
  await w.oak.outbox.pass();
  assert.deepEqual(noteWrites(w).map((body) => body.writeId), [writeId], 'one write, under its own id');
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome.code]), [['refused', OUTBOX_CODES.noteNotApplied]]);
  const told = w.oak.told('c-b');
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((entry) => [entry.writeId, entry.outcome, entry.code]), [[writeId, 'refused', OUTBOX_CODES.noteNotApplied]]);
  await w.oak.outbox.pass();
  assert.equal(noteWrites(w).length, 1);
});

test('a queued state change with a note, to a home that knows notes but does not announce the whole replay: the note goes on its own after the state, on that slice, without the version, once', async () => {
  const w = world();
  homeAt(w, PROJECTS_WITH_NOTE_REPLAY - 1);
  w.ownQuince();
  const version = w.tin.slice(w.quince.id, 's1').version;
  const writeId = legacy(w, slice(w, w.s1.id, 'in_progress', { version, append_note: 'Dug the second row.' }));
  // The home takes the note, and its answer is lost on both tries of the first pass.
  let lost = 0;
  w.after.push((record) => {
    if (record.body?.writeId === `${writeId}:note` && lost++ < 2) throw new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' });
  });
  await w.oak.outbox.pass();
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'in_progress');
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome.replay.mode, row.outcome.replay.stateDone.map((step) => step.step)]), [['queued', 'split', ['state']]]);
  await w.oak.outbox.pass();
  await w.oak.outbox.pass();
  const writes = noteWrites(w);
  assert.deepEqual(writes.map((body) => body.writeId), [writeId, `${writeId}:note`, `${writeId}:note`, `${writeId}:note`], 'the state once, then only the note again');
  assert.deepEqual(writes[0].args, { project: w.quince.id, slice: w.s1.id, state: 'in_progress', version });
  assert.deepEqual(writes[2].args, { project: w.quince.id, slice: w.s1.id, append_note: 'Dug the second row.' });
  assert.equal(writes[2].commitCheck, undefined);
  assert.deepEqual(writes[2].projectRightsAllowed, []);
  assert.equal(noteCount(w, 'Dug the second row.'), 1, 'the note landed once');
  assert.equal(w.tin.slice(w.quince.id, 's2').notes_md.includes('second row'), false, 'never on another slice');
  const [row] = w.oak.rows();
  assert.equal(row.state, 'applied');
  assert.deepEqual(row.outcome.done.map((step) => step.step), ['state', 'append_note']);
  assert.deepEqual(w.oak.told('c-b'), []);
});

test('a state change with a note whose whole write may have reached a home below the announcement goes whole again under its id: no note of its own, applied once', async () => {
  const w = world();
  homeAt(w, PROJECTS_WITH_NOTE_REPLAY - 1);
  w.ownQuince();
  w.lose();
  const writeId = assertQueued(await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress', { append_note: 'Dug the third row.' })),
    { projectId: w.quince.id, sliceId: w.s1.id, sliceKey: 's1', state: 'in_progress', appendNote: true }, { unsure: true });
  assert.equal(noteCount(w, 'Dug the third row.'), 1);
  w.after.length = 0;
  await w.oak.outbox.pass();
  assert.ok(noteWrites(w).every((body) => body.writeId === writeId && body.args.append_note === 'Dug the third row.'), 'whole, under its own id');
  assert.equal(noteCount(w, 'Dug the third row.'), 1, 'applied once');
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome.duplicate]), [['applied', true]]);
  assert.deepEqual(w.oak.told('c-b'), []);
});

test('a queued state change with a note an earlier build already sent whole goes whole again under its id after the upgrade: the note lands once', async () => {
  const w = world();
  homeAt(w, PROJECTS_WITH_NOTE_REPLAY - 1);
  w.ownQuince();
  const writeId = legacy(w, slice(w, w.s1.id, 'in_progress', { append_note: 'Dug the fifth row.' }));
  // An earlier build sent it whole; the home applied it and both answers were lost.
  w.lose();
  const step = w.oak.db.prepare('SELECT outcome_json FROM project_outbox').get().outcome_json;
  homeAt(w, PROJECTS_WITH_NOTE_REPLAY);
  await w.oak.outbox.pass();
  homeAt(w, PROJECTS_WITH_NOTE_REPLAY - 1);
  w.oak.db.prepare('UPDATE project_outbox SET outcome_json = ?').run(step);
  assert.equal(w.oak.rows()[0].attempts, 1);
  assert.equal(noteCount(w, 'Dug the fifth row.'), 1);
  w.after.length = 0;
  await w.oak.outbox.pass();
  assert.ok(noteWrites(w).every((body) => body.writeId === writeId && body.args.append_note === 'Dug the fifth row.'), 'whole, under its own id');
  assert.equal(noteCount(w, 'Dug the fifth row.'), 1, 'applied once');
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome.duplicate]), [['applied', true]]);
  assert.deepEqual(w.oak.told('c-b'), []);
});

test('a queued state change with a note, to a home that announces the whole replay, goes as one write and lands once', async () => {
  const w = world();
  homeAt(w, PROJECTS_WITH_NOTE_REPLAY);
  w.ownQuince();
  w.offline.add('tin');
  const writeId = assertQueued(await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress', { append_note: 'Dug the fourth row.' })),
    { projectId: w.quince.id, sliceId: w.s1.id, state: 'in_progress', appendNote: true });
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  await w.oak.outbox.pass();
  assert.deepEqual(noteWrites(w).map((body) => [body.writeId, body.args.state, body.args.append_note]), [[writeId, 'in_progress', 'Dug the fourth row.']]);
  assert.deepEqual(w.tin.writeIds(), [oakWrite(writeId), `${IDS.oak}:${writeId}.2`]);
  assert.equal(noteCount(w, 'Dug the fourth row.'), 1);
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome.done.map((step) => step.step)]), [['applied', ['state', 'append_note']]]);
  assert.deepEqual(w.oak.told('c-b'), []);
});

test('a queued update the home refuses is settled and told once, in ids, keys, states and codes; the queue goes on', async () => {
  const w = world();
  w.ownQuince();
  w.offline.add('tin');
  // implemented on a slice nobody claimed: the home refuses it when it lands.
  assertQueued(await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented', { commit: COMMIT, branch: 'feat/holes' })),
    { projectId: w.quince.id, sliceId: w.s1.id, state: 'implemented', commit: COMMIT, branch: 'feat/holes' });
  assertQueued(await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress')), { projectId: w.quince.id, sliceId: w.s2.id, state: 'in_progress' });
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['refused', 'applied']);
  assert.equal(w.oak.rows()[0].outcome.code, E.transition);
  assert.deepEqual([w.tin.slice(w.quince.id, 's1').state, w.tin.slice(w.quince.id, 's2').state], ['planned', 'in_progress']);
  const told = w.oak.told('c-b');
  assert.equal(told.length, 1);
  // Told with all of the session's rows of that queue: the refused one carries the code.
  assert.deepEqual(told[0].detail.rows.map((row) => [row.sliceId, row.code || null]), [[w.s1.id, E.transition], [w.s2.id, null]]);
  assert.ok(!JSON.stringify(told).includes('feat/holes'));
});

// ─── A queued update and the agent rights ───────────────────────────────────

const OTHER_COMMIT = 'b'.repeat(40);

// c-other implemented s1 from oak; c-b then claimed s2, so oak's last read
// of quince shows s1 as implemented by c-other.
async function implementedByOther(w) {
  w.ownQuince();
  w.ownQuince('c-other');
  for (const [args, conversationId] of [
    [slice(w, w.s1.id, 'in_progress'), 'c-other'],
    [slice(w, w.s1.id, 'implemented', { commit: COMMIT, branch: 'feat/holes' }), 'c-other'],
    [slice(w, w.s2.id, 'in_progress'), 'c-b'],
  ]) {
    const answer = await w.oak.run('update_slice', args, { conversationId });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  }
  assert.deepEqual(w.oak.rightCards, []);
}

test('an update that needs an agent right on the slice as last read is not queued while the home is off, whatever the right\'s level; one that needs none is', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  await implementedByOther(w);
  w.offline.add('tin');
  // Another session's implemented commit or branch: the right to plan slices.
  for (const args of [
    slice(w, w.s1.id, 'implemented', { commit: OTHER_COMMIT }),
    slice(w, 's1', 'implemented', { branch: 'feat/deeper' }),
    { project: w.quince.id, slice: w.s1.id, state: 'implemented', commit: OTHER_COMMIT, append_note: 'Dug again.' },
  ]) {
    assertHomeOffline(await w.oak.run('update_slice', args));
  }
  assert.deepEqual(w.oak.rows(), [], 'nothing waits');
  assert.deepEqual(w.oak.rightCards, [], 'no card asks');
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 3, 'only the three writes made before');
  // The implementer's own correction and the caller's own slice need no right.
  const own = assertQueued(await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented', { commit: OTHER_COMMIT }), { conversationId: 'c-other' }),
    { projectId: w.quince.id, sliceId: w.s1.id, sliceKey: 's1', state: 'implemented', commit: OTHER_COMMIT });
  const mine = assertQueued(await w.oak.run('update_slice', slice(w, w.s2.id, 'implemented', { commit: COMMIT })),
    { projectId: w.quince.id, sliceId: w.s2.id, sliceKey: 's2', state: 'implemented', commit: COMMIT });
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.body.rights]), [[own, []], [mine, []]]);
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
  assert.ok(w.tin.slice(w.quince.id, 's1').implemented_json.includes(OTHER_COMMIT));
});

test('behind a queue that cannot empty an update that needs an agent right on the slice as the home shows it is refused, not queued', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  await implementedByOther(w);
  const first = legacy(w, { project: w.quince.id, slice: w.s2.id, append_note: 'Stakes are in.' });
  // tin answers reads but not writes: the queue does not empty.
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  const answer = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented', { commit: OTHER_COMMIT }));
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.offline);
  assert.match(answer.body.error, /older queued updates for this project yet, and a new update does not overtake them\. Nothing was sent or changed/);
  assert.deepEqual(w.oak.rows().map((row) => row.write_id), [first]);
  assert.deepEqual(w.oak.rightCards, []);
  // The same slice, without the right: it waits behind the queue.
  const second = assertQueued(await w.oak.run('update_slice', { project: w.quince.id, slice: w.s1.id, append_note: 'Checked the depth.' }),
    { projectId: w.quince.id, sliceId: w.s1.id, sliceKey: 's1', appendNote: true });
  assert.deepEqual(w.oak.rows().map((row) => row.write_id), [first, second]);
  assert.ok(w.tin.slice(w.quince.id, 's1').implemented_json.includes(COMMIT));
});

test('a queued update carries no agent right: one that needs a right when it lands is refused by the home and told once, whatever the right\'s level here', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  await implementedByOther(w);
  // The last read is past its day: this relay knows nothing of the slice.
  w.clock.now += DAY + 60_000;
  w.offline.add('tin');
  const writeId = assertQueued(await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented', { commit: OTHER_COMMIT })),
    { projectId: w.quince.id, sliceId: w.s1.id, state: 'implemented', commit: OTHER_COMMIT });
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.body.rights]), [[writeId, []]]);
  w.offline.delete('tin');
  const before = w.tin.history();
  await w.oak.outbox.pass();
  await w.oak.outbox.pass();
  const replays = w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).filter((row) => row.body.writeId === writeId);
  assert.deepEqual(replays.map((row) => row.body.projectRightsAllowed), [[]], 'sent once, with no right');
  const [row] = w.oak.rows();
  assert.deepEqual([row.state, row.outcome.code], ['refused', E.rightRequired]);
  assert.equal(w.tin.history(), before, 'nothing changed on the home');
  const s1 = w.tin.slice(w.quince.id, 's1');
  assert.ok(s1.implemented_json.includes(COMMIT) && !s1.implemented_json.includes(OTHER_COMMIT));
  assert.deepEqual(w.oak.rightCards, [], 'no card asks, then or later');
  const told = w.oak.told('c-b');
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((entry) => [entry.sliceId, entry.code || null]), [[w.s1.id, E.rightRequired]]);
});

// ─── Whose queue, and whose home ─────────────────────────────────────────────

test('a queued update is delivered only to the home it was made for: no other relay is sent it, and a home paired again under another id gets nothing', async () => {
  const w = world();
  w.ownQuince();
  w.oak.unlock('c-b', 'elm');
  w.offline.add('tin');
  const writeId = assertQueued(await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress')), { projectId: w.quince.id, sliceId: w.s2.id, state: 'in_progress' });
  // elm keeps a project and a slice under the very same ids: it is not the home the update names.
  for (const table of PROJECT_TABLES.slice(0, 3)) {
    const column = table === 'projects' ? 'id' : 'project_id';
    for (const row of w.tin.db.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).all(w.quince.id)) {
      const names = Object.keys(row);
      const values = names.map((name) => (table === 'projects' && name === 'key' ? 'quince-copy' : row[name]));
      w.elm.db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...values);
    }
  }
  await w.oak.outbox.pass();
  assert.deepEqual(w.sent({ to: 'elm', path: PEER_PATHS.update_slice }), []);
  assert.deepEqual(w.elm.writeIds(), []);
  // The pairing with tin is gone and the address now answers as another relay: held, nothing sent.
  const entry = w.oak.entry('tin');
  entry.relayId = 'relay-other-id';
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.home_relay_id]), [['held', IDS.tin]]);
  assert.deepEqual(w.sent({ path: PEER_PATHS.update_slice }), []);
  assert.deepEqual(w.tin.writeIds(), []);
  // Paired again with the home itself: it lands there, once.
  entry.relayId = IDS.tin;
  await w.oak.outbox.pass();
  assert.deepEqual(w.tin.writeIds(), [oakWrite(writeId)]);
  assert.deepEqual(w.elm.writeIds(), []);
});

test('a queued update lands as the session of this relay that made it: the home records this relay and that session, whatever the stored row says', async () => {
  const w = world();
  w.ownQuince();
  w.offline.add('tin');
  const writeId = assertQueued(await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress')), { projectId: w.quince.id, sliceId: w.s2.id, state: 'in_progress' });
  // A row whose body names another relay and session as its origin: the replay builds the origin itself.
  const row = w.oak.rows()[0];
  w.oak.db.prepare('UPDATE project_outbox SET body_json = ? WHERE seq = ?').run(JSON.stringify({
    ...row.body,
    origin: { relayId: IDS.elm, conversationId: 'c-forged', lineage: [{ relayId: IDS.elm, conversationId: 'c-forged' }] },
    args: { ...row.body.args, origin: { relayId: IDS.elm, conversationId: 'c-forged' }, relay: 'elm-test' },
  }), row.seq);
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  const sent = w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).at(-1);
  assert.equal(sent.from, 'oak');
  assert.equal(sent.body.writeId, writeId);
  assert.equal(sent.body.origin.conversationId, 'c-b');
  assert.ok(!JSON.stringify(sent.body.origin).includes('c-forged'));
  assert.deepEqual(w.tin.writeIds(), [oakWrite(writeId)], 'the write id carries this relay\'s id');
  const claim = JSON.parse(w.tin.slice(w.quince.id, 's2').claimed_json || '{}');
  assert.deepEqual([claim.relayId, claim.conversationId], [IDS.oak, 'c-b']);
});

test('a relay cannot make another relay\'s queue deliver for it: a peer call reaches no outbox, and a write under another relay\'s write id is its own', async () => {
  const w = world();
  w.ownQuince();
  w.offline.add('tin');
  const writeId = assertQueued(await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress')), { projectId: w.quince.id, sliceId: w.s2.id, state: 'in_progress' });
  w.offline.delete('tin');
  // elm asks oak with every peer action: none of them runs oak's queue or reads it.
  const before = w.oak.rows();
  for (const action of Object.keys(PEER_PATHS)) {
    const reply = await w.oak.dispatcher.projectPeer({
      action,
      req: tagPrincipal({ headers: {}, body: { args: { project: w.quince.id, projectId: w.quince.id, homeRelayId: IDS.elm, slice: w.s2.id, state: 'in_progress', writeId }, writeId, replay: true, kick: true } }, peerPrincipal(w.oak.entry('elm'))),
      inbound: { inboundEnabled: () => true },
    });
    assert.ok(!JSON.stringify(reply.body).includes(writeId), `${action} answers nothing of the queue`);
  }
  assert.deepEqual(w.oak.rows(), before);
  assert.deepEqual(w.sent({ from: 'oak', to: 'tin', path: PEER_PATHS.update_slice }), [], 'nothing was delivered for it');
  // elm writes to tin under oak's write id: the home keys it by the caller, so oak's own still lands.
  await w.route('elm', w.elm.entry('tin'), 'POST', PEER_PATHS.update_slice, {
    body: { args: slice(w, w.s1.id, 'in_progress'), writeId, origin: { relayId: IDS.oak, conversationId: 'c-b' } },
  }).catch((error) => error);
  assert.ok(!w.tin.writeIds().includes(oakWrite(writeId)), 'another relay\'s call is not filed under this relay\'s id');
  await w.oak.outbox.pass();
  assert.ok(w.tin.writeIds().includes(oakWrite(writeId)));
  const claim = JSON.parse(w.tin.slice(w.quince.id, 's2').claimed_json || '{}');
  assert.deepEqual([claim.relayId, claim.conversationId], [IDS.oak, 'c-b']);
});

test('an update the pairing\'s project permission does not allow is refused, not queued: while the home is off, and behind a waiting queue', async () => {
  const w = world({ permissions: { 'oak>tin': 'read' } });
  w.ownQuince();
  w.offline.add('tin');
  for (const args of [slice(w, w.s2.id, 'in_progress'), slice(w, w.s1.id, 'implemented', { commit: COMMIT }), { project: w.quince.id, slice: w.s1.id, append_note: 'later' }]) {
    const answer = await w.oak.run('update_slice', args);
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.notEqual(answer.body.status, 'queued');
  }
  assert.deepEqual(w.oak.rows(), []);
  // A row from before the pairing was set to read waits: a new update is still refused, and the row is refused on replay.
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  const behind = await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress'));
  assert.equal(behind.status, 403, JSON.stringify(behind.body));
  assert.equal(w.oak.rows().length, 1);
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome?.code]), [['refused', CODES.forbidden]]);
  assert.deepEqual(w.tin.writeIds(), []);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
});

// The owner verified s1 on tin.
function verifiedByOwner(w) {
  const tin = w.tin.parts.service();
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress' });
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented' });
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'verified', checkNote: 'looked at it' });
}

test('a reopen of a verified slice the last read shows is refused as the live path refuses it, while the home is off and behind a waiting queue; another update still waits', async () => {
  const w = world();
  w.ownQuince();
  verifiedByOwner(w);
  const reopen = slice(w, w.s1.id, 'in_progress', { note: 'one more pass' });
  const live = await w.oak.run('update_slice', reopen);
  assert.equal(live.status, 403, JSON.stringify(live.body));
  assert.equal(live.body.code, 'PROJECT_OWNER_ONLY');
  assert.match(live.body.error, /^Only the owner reopens a verified slice\. Nothing was changed\.$/);
  const answerOf = ({ status, body }) => ({ status, code: body.code, error: body.error, relay: body.relay, sliceId: body.details?.sliceId, state: body.details?.state });
  w.offline.add('tin');
  for (const args of [reopen, slice(w, w.s1.id, 'implemented', { note: 'one more pass' })]) {
    assert.deepEqual(answerOf(await w.oak.run('update_slice', args)), answerOf(live));
  }
  assert.deepEqual(w.oak.rows(), [], 'nothing waits');
  const note = assertQueued(await w.oak.run('update_slice', { project: w.quince.id, slice: w.s1.id, append_note: 'Looked again.' }),
    { projectId: w.quince.id, sliceId: w.s1.id, sliceKey: 's1', appendNote: true });
  // tin answers reads but not writes: the queue does not empty.
  w.offline.delete('tin');
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  assert.deepEqual(answerOf(await w.oak.run('update_slice', reopen)), answerOf(live));
  const claim = assertQueued(await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress')),
    { projectId: w.quince.id, sliceId: w.s2.id, sliceKey: 's2', state: 'in_progress' });
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.body.rights]), [[note, []], [claim, []]]);
  w.before.length = 0;
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
  assert.deepEqual(w.tin.writeIds().slice(1), [note, claim].map(oakWrite), 'past the live one, no reopen reached the home');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
});

test('a reopen of a verified slice no read here showed waits by its ids, carries no right, and the home refuses it on replay', async () => {
  const w = world();
  w.ownQuince();
  verifiedByOwner(w);
  w.offline.add('tin');
  const id = assertQueued(await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress', { note: 'one more pass' })),
    { projectId: w.quince.id, sliceId: w.s1.id, state: 'in_progress' });
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.body.rights]), [[id, []]]);
  w.offline.delete('tin');
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome?.code]), [['refused', 'PROJECT_OWNER_ONLY']]);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
});

const refusalOf = ({ status, body }) => ({ status, code: body.code, error: body.error, relay: body.relay, details: body.details });

test('a reopen of a verified slice whose write got no answer is refused as the live path refuses it, with the same details (the version too), and nothing waits', async () => {
  const w = world();
  homeAt(w, PROJECTS_WITH_NOTE_REPLAY);
  w.ownQuince();
  verifiedByOwner(w);
  const reopen = slice(w, w.s1.id, 'in_progress', { note: 'one more pass' });
  const live = await w.oak.run('update_slice', reopen);
  assert.equal(live.body.code, 'PROJECT_OWNER_ONLY', JSON.stringify(live.body));
  assert.equal(live.body.details.version, w.tin.slice(w.quince.id, 's1').version);
  // tin answers reads; the write is not taken (unsent), or its answer is lost (unsure).
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  assert.deepEqual(refusalOf(await w.oak.run('update_slice', reopen)), refusalOf(live));
  w.before.length = 0;
  w.lose();
  assert.deepEqual(refusalOf(await w.oak.run('update_slice', { ...reopen, version: w.tin.slice(w.quince.id, 's1').version })), refusalOf(live));
  assert.deepEqual(w.oak.rows(), [], 'nothing waits');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
});

test('a reopen of a verified slice the last read shows is refused with the live path\'s details, the version too, while the home is off', async () => {
  const w = world();
  w.ownQuince();
  verifiedByOwner(w);
  const reopen = slice(w, w.s1.id, 'implemented', { note: 'one more pass' });
  const live = await w.oak.run('update_slice', reopen);
  assert.equal(live.body.code, 'PROJECT_OWNER_ONLY', JSON.stringify(live.body));
  w.offline.add('tin');
  const queued = await w.oak.run('update_slice', reopen);
  assert.equal(queued.body.details.version, w.tin.slice(w.quince.id, 's1').version);
  assert.deepEqual(refusalOf(queued), refusalOf(live));
  assert.deepEqual(w.oak.rows(), []);
});

test('a reopen with a bad commit or a stale version answers as the live path does, while the home is off and behind a waiting queue; nothing waits', async () => {
  const w = world();
  homeAt(w, PROJECTS_WITH_NOTE_REPLAY);
  w.ownQuince();
  verifiedByOwner(w);
  const badCommit = slice(w, w.s1.id, 'implemented', { note: 'one more pass', commit: 'not-a-commit' });
  const live = await w.oak.run('update_slice', badCommit);
  assert.equal(live.status, 400, JSON.stringify(live.body));
  assert.equal(live.body.details?.field, 'commit');
  const stale = slice(w, w.s1.id, 'in_progress', { note: 'one more pass', version: w.tin.slice(w.quince.id, 's1').version - 1 });
  const liveStale = await w.oak.run('update_slice', stale);
  assert.equal(liveStale.body.code, E.conflict, JSON.stringify(liveStale.body));
  w.offline.add('tin');
  assert.deepEqual(refusalOf(await w.oak.run('update_slice', badCommit)), refusalOf(live));
  // The home answers a stale version a conflict first: not judged here, and it does not wait.
  assertHomeOffline(await w.oak.run('update_slice', stale));
  assert.deepEqual(w.oak.rows(), [], 'nothing waits');
  // Behind a waiting queue: the same.
  w.offline.delete('tin');
  const note = legacy(w, { project: w.quince.id, slice: w.s2.id, append_note: 'Later.' });
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  assert.deepEqual(refusalOf(await w.oak.run('update_slice', badCommit)), refusalOf(live));
  const behind = await w.oak.run('update_slice', stale);
  assert.equal(behind.status, 503, JSON.stringify(behind.body));
  assert.equal(behind.body.status, undefined, 'never queued');
  assert.deepEqual(w.oak.rows().map((row) => row.write_id), [note]);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
});

// ─── Order ───────────────────────────────────────────────────────────────────

test('rows an older OAR queued for a home that was off are applied in order; another home is not held; a new write does not overtake', async () => {
  const w = world();
  w.ownQuince();
  w.oak.unlock('c-b', 'elm');
  const queued = [slice(w, w.s1.id, 'in_progress'), slice(w, w.s2.id, 'in_progress'), slice(w, w.s1.id, 'implemented')].map((args) => legacy(w, args));
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.kind, row.state, row.maybe_sent]), queued.map((id) => [id, 'write', 'queued', 0]));

  // Project Q on elm meanwhile: answered at once.
  const other = await w.oak.run('update_slice', { relay: 'elm-test', project: w.larch.id, slice: 'l1', state: 'in_progress' });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(w.elm.slice(w.larch.id, 'l1').state, 'in_progress');
  assert.deepEqual(w.tin.writeIds(), []);

  // A new write runs the queue first, then goes out.
  const fourth = await w.oak.run('update_slice', slice(w, w.s2.id, 'implemented'));
  assert.equal(fourth.status, 200, JSON.stringify(fourth.body));
  const writes = w.tin.writeIds();
  assert.deepEqual(writes.slice(0, 3), queued.map(oakWrite));
  assert.equal(writes.length, 4);
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied', 'applied']);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented');
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'implemented');
  assert.deepEqual(w.oak.told('c-b'), [], 'all applied: nothing told');
});

test('a row an older OAR queued is replayed once and settled: a later pass and a later write send it no more', async () => {
  const w = world();
  w.ownQuince();
  const id = legacy(w, slice(w, w.s1.id, 'in_progress'));
  await w.oak.outbox.pass();
  const [row] = w.oak.rows();
  assert.equal(row.state, 'applied', JSON.stringify(row.outcome));
  assert.equal(row.outcome.duplicate ?? false, false);
  assert.deepEqual(w.tin.writeIds(), [oakWrite(id)]);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'in_progress');
  assert.equal(w.oak.outbox.waiting(IDS.tin, w.quince.id), 0);
  await w.oak.outbox.pass();
  const read = await w.oak.run('read_project', { project: w.quince.id });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.pendingWrites, undefined, 'nothing pending');
  const next = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented'));
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).filter((sent) => sent.body.writeId === id).length, 1, 'sent once');
  assert.deepEqual(w.oak.rows().map((entry) => entry.state), ['applied']);
  assert.deepEqual(w.oak.told('c-b'), []);
});

test('behind a queue that cannot empty an update that may wait joins it in order; one that needs a right is refused with older updates waiting', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  // tin answers reads but not writes: the queue does not empty.
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  const first = w.oak.rows()[0].write_id;
  for (const args of [{ project: w.quince.id, slice: 's2', notes: 'deeper' }, slice(w, w.s2.id, 'dropped', { note: 'not needed' })]) {
    const answer = await w.oak.run('update_slice', args);
    assert.equal(answer.status, 503, JSON.stringify(answer.body));
    assert.equal(answer.body.code, CODES.offline);
    assert.match(answer.body.error, /older queued updates for this project yet, and a new update does not overtake them\. Nothing was sent or changed/);
  }
  assert.equal(w.oak.rows().length, 1);
  // The view the home answered is older than the queue: the update waits behind it, by the view's ids and keys.
  const second = assertQueued(await w.oak.run('update_slice', { project: w.quince.id, slice: 's2', state: 'in_progress' }), { projectId: w.quince.id, sliceId: w.s2.id, sliceKey: 's2', state: 'in_progress' });
  const third = assertQueued(await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented')), { projectId: w.quince.id, sliceId: w.s1.id, sliceKey: 's1', state: 'implemented' });
  assert.deepEqual(w.oak.rows().map((row) => row.write_id), [first, second, third]);
  assert.deepEqual(w.tin.writeIds(), []);
  assert.equal(w.oak.rightCards.length, 0);
  w.before.length = 0;
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied', 'applied']);
  assert.deepEqual(w.tin.writeIds(), [first, second, third].map(oakWrite));
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented');
  const after = await w.oak.run('update_slice', { project: w.quince.id, slice: 's2', notes: 'deeper' });
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(w.oak.rows().length, 3);
});

test('a new write behind a queue that cannot empty names a slice the read does not show: by id it waits behind the queue, by key it is refused; both land in order', async () => {
  const w = world();
  w.ownQuince();
  w.tin.parts.service().addSlice(owner, 'quince', { milestone: 'm1', key: 's3', title: 'Fence', state: 'ready' });
  const s3 = w.tin.slice(w.quince.id, 's3');
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  // tin takes no write, and its read misses s3, as one from before the queue would.
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw new RemoteRelayError(CODES.offline, 'refused', { detail: 'ECONNREFUSED' });
  });
  w.after.push((record, reply) => {
    if (record.path !== PEER_PATHS.read_project) return;
    for (const milestone of reply.body.milestones || []) milestone.slices = milestone.slices.filter((entry) => entry.id !== s3.id);
  });
  const byKey = await w.oak.run('update_slice', { project: w.quince.id, slice: 's3', state: 'in_progress' });
  assert.equal(byKey.status, 503, JSON.stringify(byKey.body));
  assert.equal(byKey.body.code, CODES.offline);
  assert.match(byKey.body.error, /a new update does not overtake them/);
  const next = assertQueued(await w.oak.run('update_slice', slice(w, s3.id, 'in_progress')), { projectId: w.quince.id, sliceId: s3.id, state: 'in_progress' });
  assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.body.args.slice]), [[first, w.s1.id], [next, s3.id]]);
  w.before.length = 0;
  w.after.length = 0;
  await w.oak.outbox.pass();
  assert.deepEqual(w.tin.writeIds(), [first, next].map(oakWrite));
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
  assert.equal(w.tin.slice(w.quince.id, 's3').state, 'in_progress');
});

test('a new write behind a queued update_project that cannot go out names its new slice by key: refused, nothing stored; after the queue it applies', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  legacy(w, { project: w.quince.id, slices: { add: [{ milestone: 'm1', key: 's3', title: 'Fence' }] } }, { action: 'update_project', rights: ['slices'], maybeSent: true });
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_project) throw new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' });
  });
  const early = await w.oak.run('update_slice', { project: w.quince.id, slice: 's3', state: 'in_progress' });
  assert.equal(early.status, 503, JSON.stringify(early.body));
  assert.equal(early.body.code, CODES.offline);
  assert.match(early.body.error, /older queued updates/);
  assert.doesNotMatch(early.body.error, /does not show slice/);
  assert.deepEqual(w.oak.rows().map((row) => [row.action, row.state]), [['update_project', 'queued']]);
  w.before.length = 0;
  const later = await w.oak.run('update_slice', { project: w.quince.id, slice: 's3', state: 'in_progress' });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  assert.equal(w.tin.slice(w.quince.id, 's3').state, 'in_progress');
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied']);
});

test('a new write is planned on the project as the queue left it: planned after a waiting drop asks for the right and applies', async () => {
  const w = world();
  w.ownQuince();
  legacy(w, slice(w, w.s2.id, 'dropped', { note: 'not this year' }), { rights: ['slices'], maybeSent: true });
  assert.deepEqual(w.oak.rightCards, []);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'ready');
  // Read now, s2 is ready (planned needs no right); after the drop it is dropped.
  const planned = await w.oak.run('update_slice', slice(w, w.s2.id, 'planned'));
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.deepEqual(w.oak.rightCards, ['slices']);
  assert.deepEqual(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).at(-1).body.projectRightsAllowed, ['slices']);
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'planned');
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied']);
});

test('a new write is planned on the project as the queue left it: a verified after another session\'s waiting implemented runs the commit check and applies', async () => {
  const w = world();
  w.ownQuince();
  w.ownQuince('c-other');
  w.tin.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify({ url: 'https://example.test/quince.git', branch: 'main' }), w.quince.id);
  assert.equal((await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress'), { conversationId: 'c-other' })).status, 200);
  legacy(w, slice(w, w.s1.id, 'implemented', { commit: COMMIT, branch: 'main' }), { conversationId: 'c-other' });
  // Read now, s1 is in progress (no commit check); after the queue it is implemented.
  const verified = await w.oak.run('update_slice', slice(w, w.s1.id, 'verified', { commit: COMMIT, check_note: 'ran it' }));
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const sent = w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).at(-1);
  assert.equal(sent.body.args.state, 'verified');
  assert.equal(sent.body.commitCheck?.result, 'ok');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
  // The write, and the settled drift watch the ok check leaves.
  assert.deepEqual(w.oak.rows().map((row) => [row.kind, row.action, row.state, !!row.outcome?.watch]), [['write', 'update_slice', 'applied', false], ['recheck', 'commit_check_result', 'applied', true]]);
});

// ─── A refused replay ────────────────────────────────────────────────────────

test('a refused replay is settled with its outcome and the queue goes on; the live caller is told once, an archived one not', async () => {
  const w = world();
  w.ownQuince();
  w.ownQuince('c-other');
  // A read before: the told outcome names the project and slices by key too.
  assert.equal((await w.oak.run('read_project', { project: 'quince' })).status, 200);
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  const second = legacy(w, slice(w, w.s2.id, 'in_progress'));
  legacy(w, slice(w, w.s2.id, 'in_progress'), { conversationId: 'c-other' });
  const third = legacy(w, slice(w, w.s1.id, 'implemented'));
  // The owner verifies s2 meanwhile.
  const tin = w.tin.parts.service();
  tin.setSliceState(owner, w.quince.id, w.s2.id, { state: 'in_progress' });
  tin.setSliceState(owner, w.quince.id, w.s2.id, { state: 'implemented' });
  tin.setSliceState(owner, w.quince.id, w.s2.id, { state: 'verified', checkNote: 'looked at it' });
  w.oak.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run('c-other');
  await w.oak.outbox.pass();
  const rows = w.oak.rows();
  assert.deepEqual(rows.map((row) => row.state), ['applied', 'refused', 'refused', 'applied']);
  assert.equal(rows[1].outcome.code, rows[2].outcome.code);
  assert.equal(rows[1].outcome.sliceState, 'verified');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'implemented');
  assert.deepEqual(w.sent({ path: PEER_PATHS.update_slice }).filter((row) => row.body.origin.conversationId === 'c-other').length, 1, 'the archived caller\'s row went out');
  const told = w.oak.told('c-b');
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((row) => [row.writeId, row.outcome]), [
    [first, 'applied'], [second, 'refused'], [third, 'applied'],
  ]);
  assert.equal(told[0].detail.rows[1].reason, outboxReason(rows[1].outcome.code, { state: 'verified' }) || undefined);
  assert.deepEqual(w.oak.told('c-other'), []);
  const line = buildRelayEventMessageText([told[0]]);
  assert.match(line, /project_outbox: the updates this session queued for project "quince" \(prj_[^)]+\) on relay "tin-test"/);
  assert.match(line, new RegExp(`update_slice slice s2 \\(${w.s2.id}\\) to in_progress \\(write ${second}\\) → refused ${rows[1].outcome.code}`));
});

test('a queued row that carries a version is refused, never applied, when its home does not check versions; told, and the queue goes on', async () => {
  const w = world();
  w.ownQuince();
  // A live write with a version to that home: refused before anything is sent.
  const live = await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress', { version: 1 }));
  assert.equal(live.status, 409, JSON.stringify(live.body));
  assert.equal(live.body.code, CODES.projectHomeOutdated);
  assert.match(live.body.error, /runs an older OAR that does not check the version a write carries .*nothing was sent or changed/);
  assert.equal(w.sent({ to: 'tin', method: 'POST' }).length, 0);
  const s1Version = w.tin.slice(w.quince.id, 's1').version;
  const versioned = legacy(w, slice(w, w.s1.id, 'in_progress', { version: s1Version }));
  const plain = legacy(w, slice(w, w.s2.id, 'in_progress'));
  await w.oak.outbox.pass();
  const rows = w.oak.rows();
  assert.deepEqual(rows.map((row) => [row.write_id, row.state]), [[versioned, 'refused'], [plain, 'applied']]);
  assert.equal(rows[0].outcome.code, CODES.projectHomeOutdated);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).filter((row) => row.body.writeId === versioned).length, 0, 'never sent');
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'planned');
  assert.equal(w.tin.slice(w.quince.id, 's2').state, 'in_progress');
  assert.deepEqual(w.tin.writeIds(), [oakWrite(plain)]);
  const [told] = w.oak.told('c-b');
  assert.deepEqual(told.detail.rows.map((row) => [row.writeId, row.outcome, row.code ?? null]), [[versioned, 'refused', CODES.projectHomeOutdated], [plain, 'applied', null]]);
  assert.equal(told.detail.rows[0].reason, 'that relay runs an older OAR that does not check its version');

  // A home that checks versions (projects 3) takes the same kind of row.
  const z = world();
  z.ownQuince();
  const identity = z.tin.registry.selfIdentity();
  z.tin.registry.selfIdentity = () => ({ ...identity, remoteRelays: { ...identity.remoteRelays, projects: 3 } });
  const checked = legacy(z, slice(z, z.s1.id, 'in_progress', { version: z.tin.slice(z.quince.id, 's1').version }));
  await z.oak.outbox.pass();
  assert.deepEqual(z.oak.rows().map((row) => [row.write_id, row.state]), [[checked, 'applied']]);
  assert.equal(z.tin.slice(z.quince.id, 's1').state, 'in_progress');
});

// ─── What never queues ───────────────────────────────────────────────────────

test('while the home is off every write that may not wait answers PROJECT_HOME_OFFLINE and stores nothing; a 403, any 4xx and a 429 answer as they are', async () => {
  const w = world({ permissions: { 'oak>elm': 'read' }, levels: { oak: { slices: 'always', projects: 'always' } } });
  w.ownQuince();
  w.oak.unlock('c-b', 'elm');
  w.offline.add('tin');
  for (const [what, args] of [
    ['update_project', ['update_project', { project: w.quince.id, goal: 'More fruit' }]],
    ['notes', ['update_slice', { project: w.quince.id, slice: w.s1.id, notes: 'later' }]],
    ['dropped', ['update_slice', slice(w, w.s1.id, 'dropped', { note: 'not needed' })]],
    ['planned', ['update_slice', slice(w, w.s2.id, 'planned')]],
    ['a key no ref resolves', ['update_slice', { project: 'quince', slice: 's1', state: 'in_progress' }]],
    ['a slice key', ['update_slice', { project: w.quince.id, slice: 's1', state: 'in_progress' }]],
    ['a verified with an unknown repo', ['update_slice', slice(w, w.s1.id, 'verified', { commit: COMMIT, check_note: 'ran it' })]],
    ['a state with a link', ['update_slice', slice(w, w.s1.id, 'in_progress', { link: { kind: 'url', ref: 'https://example.com/holes' } })]],
    ['a state with a target branch', ['update_slice', slice(w, w.s1.id, 'in_progress', { target_branch: 'release' })]],
    ['a state with dependencies', ['update_slice', slice(w, w.s1.id, 'in_progress', { depends_on: [] })]],
    ['a move to another milestone', ['update_slice', { project: w.quince.id, slice: w.s1.id, milestone: 'm1' }]],
  ]) {
    w.clock.now += 61_000;
    const answer = await w.oak.run(...args);
    assert.equal(answer.body.code, CODES.projectHomeOffline, `${what}: ${JSON.stringify(answer.body)}`);
    assertHomeOffline(answer);
  }
  assert.equal(w.oak.rightCards.length, 0);
  assert.deepEqual(w.oak.rows(), []);
  // The home answers: a 403 here, its 4xx and its 429 answer now.
  w.offline.delete('tin');
  const forbidden = await w.oak.run('update_slice', { relay: 'elm-test', project: w.larch.id, slice: 'l1', state: 'in_progress' });
  assert.equal(forbidden.status, 403);
  const missing = await w.oak.run('update_slice', { project: w.quince.id, slice: 'nope', state: 'in_progress' });
  assert.equal(missing.body.code, E.sliceNotFound);
  w.after.push((record, reply) => {
    if (record.path === PEER_PATHS.update_slice) Object.assign(reply, { status: 429, body: { ok: false, code: CODES.rateLimited, error: 'slow down' } });
  });
  const slow = await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress'));
  assert.equal(slow.status, 429);
  w.after.length = 0;
  assert.deepEqual(w.oak.rows(), []);
  // A key waits only for the session's own project, as its last read showed it (the calls above read it).
  w.offline.add('tin');
  w.oak.setRef('c-other', { homeRelayId: IDS.tin, projectId: 'prj_another' });
  w.oak.unlock('c-other', 'tin');
  const otherKey = await w.oak.run('update_slice', { relay: 'tin-test', project: 'quince', slice: 's1', state: 'in_progress' }, { conversationId: 'c-other' });
  assertHomeOffline(otherKey);
  assert.deepEqual(w.oak.rows(), []);
  const byKey = await w.oak.run('update_slice', { project: 'quince', slice: 's1', state: 'in_progress' });
  assertQueued(byKey, { projectId: w.quince.id, sliceId: w.s1.id, sliceKey: 's1', state: 'in_progress' });
  assert.deepEqual(w.oak.rows().map((row) => [row.body.args.project, row.body.args.slice]), [[w.quince.id, w.s1.id]], 'stored by ids');
});

test('the last read is in memory only: a fresh outbox resolves no key', () => {
  const db = schemaDatabase();
  const outbox = createProjectOutbox({ db, setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  const own = { homeRelayId: IDS.tin, projectId: 'prj_q' };
  const view = { project: { id: 'prj_q', key: 'quince', repo: { url: 'https://example.test/q.git', branch: 'main' } }, milestones: [{ slices: [{ id: 'slc_1', key: 's1' }] }] };
  assert.equal(outbox.resolveIds(IDS.tin, own, { project: 'quince', slice: 's1' }), null);
  assert.equal(outbox.knownRepo(IDS.tin, 'prj_q'), null);
  outbox.remember(IDS.tin, view);
  assert.deepEqual(outbox.resolveIds(IDS.tin, own, { project: 'quince', slice: 's1' }), { projectId: 'prj_q', sliceId: 'slc_1', sliceKey: 's1', targetBranch: null });
  assert.deepEqual(outbox.knownRepo(IDS.tin, 'prj_q'), { repo: view.project.repo });
  assert.equal(outbox.resolveIds(IDS.elm, own, { project: 'quince', slice: 's1' }), null, 'another relay');
  const restarted = createProjectOutbox({ db, setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  assert.equal(restarted.resolveIds(IDS.tin, own, { project: 'quince', slice: 's1' }), null);
});

// ─── Same write id ───────────────────────────────────────────────────────────

for (const [action, args, path] of [
  ['update_slice with notes (a right)', (w) => ['update_slice', { project: w.quince.id, slice: 's1', notes: 'dig deeper' }], PEER_PATHS.update_slice],
  ['update_project', (w) => ['update_project', { project: w.quince.id, milestones: { add: [{ key: 'm3', title: 'Harvest' }] } }], PEER_PATHS.update_project],
]) {
  test(`${action}: a timeout after the home applied it answers PROJECT_HOME_OFFLINE, outcome unknown, with its write id and queues nothing; a legacy row under that id replays as a duplicate with one history row`, async () => {
    const w = world({ levels: { oak: { slices: 'always' } } });
    w.ownQuince();
    w.lose(path);
    const before = w.tin.history();
    const answer = await w.oak.run(...args(w));
    const sent = w.sent({ path });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].body.writeId, sent[0].body.writeId, 'sent again under the same id');
    assertHomeOffline(answer, { unknown: sent[0].body.writeId });
    assert.match(answer.body.error, /Read the project there before you write again; nothing waits in a queue/);
    assert.deepEqual(w.oak.rows(), []);
    assert.equal(w.tin.history(), before + 1);
    w.after.length = 0;
    // The same loss, queued by an older OAR under that write id: its replay is a duplicate there.
    const { relay: _relay, ...rest } = args(w)[1];
    legacy(w, rest, { action: args(w)[0], writeId: sent[0].body.writeId, rights: ['slices'], maybeSent: true, sliceRow: args(w)[0] === 'update_slice' ? w.s1 : null });
    await w.oak.outbox.pass();
    const [settled] = w.oak.rows();
    assert.equal(settled.state, 'applied');
    assert.equal(settled.outcome.duplicate, true);
    const replayed = w.sent({ path }).at(-1);
    assert.equal(replayed.body.writeId, sent[0].body.writeId);
    assert.deepEqual(replayed.body.projectRightsAllowed, ['slices']);
    assert.equal(w.tin.history(), before + 1);
    assert.deepEqual(w.oak.told('c-b'), []);
  });
}

test('update_project with slices.move whose answer is lost answers PROJECT_HOME_OFFLINE, outcome unknown; nothing waits, with or without a move', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  w.tin.parts.service().addMilestone(owner, 'quince', { key: 'm2', title: 'Pruning' });
  w.lose(PEER_PATHS.update_project);
  const answer = await w.oak.run('update_project', { project: w.quince.id, milestones: { add: [{ key: 'm3', title: 'Harvest' }] }, slices: { move: [{ slice: 's2', milestone: 'm2' }] } });
  assertHomeOffline(answer, { unknown: w.sent({ path: PEER_PATHS.update_project })[0].body.writeId });
  assert.deepEqual(w.oak.rows(), []);
  // The home did apply it; only its answer was lost.
  const m2 = w.tin.db.prepare('SELECT id FROM project_milestones WHERE project_id = ? AND key = ?').get(w.quince.id, 'm2');
  assert.equal(w.tin.slice(w.quince.id, 's2').milestone_id, m2.id);
  // Without a move the same loss answers alike.
  const plain = await w.oak.run('update_project', { project: w.quince.id, milestones: { add: [{ key: 'm4', title: 'Storing' }] } });
  assertHomeOffline(plain, { unknown: w.sent({ path: PEER_PATHS.update_project }).at(-1).body.writeId });
  assert.deepEqual(w.oak.rows(), []);
});

test('only the write request itself may have reached the home: a move whose new home\'s identity times out is no unknown outcome (an update_slice waits under its write id, an update_project answers PROJECT_HOME_OFFLINE)', async () => {
  for (const action of ['update_slice', 'update_project']) {
    const args = action === 'update_slice' ? (w) => slice(w, w.s1.id, 'in_progress') : (w) => ({ project: w.quince.id, milestones: { add: [{ key: 'm3', title: 'Harvest' }] } });
    const w = world({ levels: { oak: { slices: 'always' } } });
    w.ownQuince();
    let moved = false;
    w.before.push((record) => {
      if (record.to === 'tin' && record.path === PEER_PATHS[action] && !moved) {
        moved = true;
        moveProject(w, 'quince', 'tin', 'elm');
      }
      if (record.to === 'elm' && record.method === 'GET') throw new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' });
    });
    const answer = await w.oak.run(action, args(w));
    if (action === 'update_project') {
      assertHomeOffline(answer);
      assert.deepEqual(w.oak.rows(), [], action);
      continue;
    }
    // The old home answered that the project moved: the update was not applied, and waits under the id it went out with.
    const writeId = assertQueued(answer, { projectId: w.quince.id, sliceId: w.s1.id, sliceKey: 's1', state: 'in_progress' });
    assert.equal(writeId, w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).at(-1).body.writeId);
    assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.home_relay_id, row.maybe_sent ? 1 : 0]), [[writeId, IDS.tin, 0]]);
    w.before.length = 0;
    await w.oak.outbox.pass();
    await w.oak.outbox.pass();
    assert.deepEqual(w.elm.writeIds(), [oakWrite(writeId)]);
    assert.deepEqual(w.tin.writeIds(), []);
  }
});

test('read_project from this relay lists the pending updates and marks their slices', async () => {
  const w = world();
  w.ownQuince();
  const queued = legacy(w, slice(w, w.s2.id, 'in_progress'), { maybeSent: true });
  // The read answers before any pass delivers the row.
  const read = await w.oak.run('read_project', { project: 'quince' });
  assert.deepEqual(read.body.pendingWrites, [{ writeId: queued, action: 'update_slice', sliceId: w.s2.id, state: 'in_progress', queuedAt: new Date(w.clock.now).toISOString(), status: 'queued', outcome: 'unknown' }]);
  const slices = read.body.milestones.flatMap((milestone) => milestone.slices);
  assert.deepEqual(slices.map((entry) => [entry.key, entry.updatePending === true]), [['s1', false], ['s2', true]]);
  // A slice read lists only that slice's pending updates.
  const two = await w.oak.run('read_project', { project: 'quince', slice: 's2' });
  assert.equal(two.status, 200, JSON.stringify(two.body));
  assert.deepEqual([two.body.slice.key, two.body.slice.updatePending, two.body.pendingWrites], ['s2', true, read.body.pendingWrites]);
  const one = await w.oak.run('read_project', { project: 'quince', slice: 's1' });
  assert.deepEqual([one.body.slice.key, one.body.slice.updatePending, one.body.pendingWrites], ['s1', undefined, undefined]);
});

// ─── A queued verified ───────────────────────────────────────────────────────

for (const reopened of [false, true]) {
  test(`a queued verified an older OAR left carries the commit check of call time${reopened ? '; a slice reopened meanwhile refuses it, and that is told' : ' and the home stores its time'}`, async () => {
    const w = world();
    w.ownQuince();
    const tin = w.tin.parts.service();
    const repo = { url: 'https://example.test/quince.git', branch: 'main' };
    w.tin.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify(repo), w.quince.id);
    tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress' });
    tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', commit: COMMIT, branch: 'main' });
    assert.equal((await w.oak.run('read_project', { project: 'quince' })).status, 200);
    // The check oak made when the session called, stored with the row.
    const commitCheck = await w.oak.parts.verifier().checkForVerify({ conversationId: 'c-b', repo, commit: COMMIT });
    legacy(w, slice(w, w.s1.id, 'verified', { commit: COMMIT, check_note: 'ran it' }), { extra: { commitCheck, repo } });
    const [row] = w.oak.rows();
    assert.equal(row.body.commitCheck.checkedAt, AT);
    assert.equal(row.body.commitCheck.result, 'ok');
    if (reopened) tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress', note: 'one more pass' });
    w.clock.now += 60_000;
    await w.oak.outbox.pass();
    const [settled] = w.oak.rows();
    if (!reopened) {
      assert.equal(settled.state, 'applied', JSON.stringify(settled.outcome));
      assert.equal(w.tin.slice(w.quince.id, 's1').state, 'verified');
      assert.equal(w.tin.slice(w.quince.id, 's1').commit_checked_at, AT);
      assert.deepEqual(w.oak.told('c-b'), []);
      return;
    }
    assert.equal(settled.state, 'refused');
    assert.equal(settled.outcome.code, E.transition);
    assert.equal(settled.outcome.sliceState, 'in_progress');
    const [told] = w.oak.told('c-b');
    assert.equal(told.detail.rows[0].reason, 'the slice is in_progress now');
    assert.ok(!JSON.stringify(told).includes('ran it'), 'the check note stays out');
  });
}

test('a commit id padded with zeros is refused here, while the home is off and once it answers; nothing is queued or sent', async () => {
  const w = world();
  w.ownQuince();
  const tin = w.tin.parts.service();
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'in_progress' });
  tin.setSliceState(owner, w.quince.id, w.s1.id, { state: 'implemented', commit: COMMIT, branch: 'main' });
  assert.equal((await w.oak.run('read_project', { project: 'quince' })).status, 200);
  w.offline.add('tin');
  const padded = `bbbf8c85${'0'.repeat(32)}`;
  for (const [state, off] of [['implemented', true], ['verified', true], ['implemented', false], ['verified', false]]) {
    if (!off) w.offline.delete('tin');
    const answer = await w.oak.run('update_slice', { project: 'quince', slice: 's1', state, commit: padded, check_note: 'ran it' });
    assert.equal(answer.status, 400, JSON.stringify(answer.body));
    assert.equal(answer.body.code, E.invalid);
    assert.match(answer.body.error, /Looks padded with zeros: pass the real full id \(git rev-parse <hex>\)/);
  }
  assert.deepEqual(w.oak.rows(), []);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
});

// ─── Moved and unpaired ──────────────────────────────────────────────────────

test('a queue whose home answers PROJECT_MOVED lands on the new home once; the refs and the rows follow after it answered', async () => {
  const w = world();
  w.ownQuince();
  w.oak.setRef('c-other', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, unverified: true });
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  const second = legacy(w, slice(w, w.s2.id, 'in_progress'));
  moveProject(w, 'quince', 'tin', 'elm');
  await w.oak.outbox.pass();
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
  assert.deepEqual(w.elm.writeIds(), [oakWrite(first), oakWrite(second)]);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 1, 'the old home was asked once');
  assert.equal(w.sent({ to: 'elm', path: PEER_PATHS.update_slice }).length, 2);
  assert.equal(w.oak.rows()[1].home_relay_id, IDS.elm);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
  assert.equal(w.oak.ref('c-other').homeRelayId, IDS.elm);
});

test('a new write after a move does not overtake the queue: the rows follow the refs to the new home and go out first', async () => {
  const w = world();
  w.ownQuince();
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  moveProject(w, 'quince', 'tin', 'elm');
  // The pre-read follows the move to elm: the rows go there with the refs.
  const second = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented'));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const writes = w.elm.writeIds();
  assert.equal(writes.length, 2);
  assert.equal(writes[0], oakWrite(first));
  assert.equal(w.elm.slice(w.quince.id, 's1').state, 'implemented');
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.home_relay_id]), [['applied', IDS.elm]]);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
});

for (const [label, failure] of [
  ['a 502', () => remoteRelayHttpError({ name: 'elm-test' }, 502, { ok: false, error: 'Bad gateway' })],
  ['no connection', () => new RemoteRelayError(CODES.offline, 'relay elm-test is not reachable (ECONNREFUSED)', { detail: 'ECONNREFUSED' })],
  ['a timeout', () => new RemoteRelayError(CODES.offline, 'timed out after 15 s', { detail: 'timed out after 15 s' })],
]) {
  test(`a new write whose move the new home does not confirm (${label} on the read there) is queued behind the queue, under the old home; both land in order on the new home`, async () => {
    const w = world();
    w.ownQuince();
    const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
    moveProject(w, 'quince', 'tin', 'elm');
    // elm answers its identity, then not the read.
    w.before.push((record) => {
      if (record.to === 'elm' && record.path === PEER_PATHS.read_project) throw failure();
    });
    const second = await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress'));
    const later = assertQueued(second, { projectId: w.quince.id, sliceId: w.s2.id, state: 'in_progress' });
    assert.deepEqual(w.oak.rows().map((row) => [row.write_id, row.home_relay_id]), [[first, IDS.tin], [later, IDS.tin]]);
    assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin);
    assert.equal(w.sent({ path: PEER_PATHS.update_slice }).length, 0);
    w.before.length = 0;
    await w.oak.outbox.pass();
    await w.oak.outbox.pass();
    assert.deepEqual(w.elm.writeIds(), [oakWrite(first), oakWrite(later)]);
    assert.deepEqual(w.tin.writeIds(), []);
    assert.deepEqual(w.oak.rows().map((row) => [row.state, row.home_relay_id]), [['applied', IDS.elm], ['applied', IDS.elm]]);
    assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
    assert.equal(w.elm.slice(w.quince.id, 's2').state, 'in_progress');
  });
}

test('a move that lands during a write\'s drain takes the own project to a relay not opened here; the write goes out after the queue', async () => {
  const w = world();
  w.ownQuince();
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  const next = legacy(w, slice(w, w.s2.id, 'in_progress'));
  let moved = false;
  w.before.push((record) => {
    if (record.to === 'tin' && record.path === PEER_PATHS.update_slice && !moved) {
      moved = true;
      moveProject(w, 'quince', 'tin', 'elm');
    }
  });
  const write = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented'));
  assert.equal(write.status, 200, JSON.stringify(write.body));
  const writes = w.elm.writeIds();
  assert.deepEqual(writes.slice(0, 2), [oakWrite(first), oakWrite(next)]);
  assert.equal(writes.length, 3);
  assert.equal(w.elm.slice(w.quince.id, 's1').state, 'implemented');
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.elm);
});

test('a moved queue whose new home does not answer stays with the old home; no ref follows', async () => {
  const w = world();
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  moveProject(w, 'quince', 'tin', 'elm');
  w.offline.add('elm');
  await w.oak.outbox.pass();
  const [row] = w.oak.rows();
  assert.deepEqual([row.state, row.home_relay_id], ['queued', IDS.tin]);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin);
});

test('a replay whose project moved to a relay with a read-only pairing is refused here; nothing goes there', async () => {
  const w = world({ permissions: { 'oak>elm': 'read' } });
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  moveProject(w, 'quince', 'tin', 'elm');
  await w.oak.outbox.pass();
  const [row] = w.oak.rows();
  assert.equal(row.state, 'refused');
  assert.equal(row.outcome.code, CODES.forbidden);
  assert.equal(w.sent({ to: 'elm' }).length, 0);
  assert.equal(w.oak.ref('c-b').homeRelayId, IDS.tin);
  assert.equal(w.oak.told('c-b')[0].detail.rows[0].reason, 'this relay\'s pairing no longer allows it');
});

test('an unpaired home\'s rows are held; re-pairing with the same relay id resumes them', async () => {
  const w = world();
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  const entry = w.oak.entry('tin');
  w.oak.entries.splice(w.oak.entries.indexOf(entry), 1);
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['held', 'held']);
  assert.equal(w.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
  const read = await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id });
  assert.equal(read.body.code, CODES.unknown);
  w.oak.entries.push({ ...entry, id: 'r-tin-again' });
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
});

test('a downgrade to read and a deleted caller refuse a row here; nothing is sent', async () => {
  const w = world();
  w.ownQuince();
  w.ownQuince('c-other');
  legacy(w, slice(w, w.s1.id, 'in_progress'), { conversationId: 'c-other' });
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  w.oak.db.prepare(`UPDATE conversations SET status = 'deleted' WHERE id = ?`).run('c-other');
  w.oak.entry('tin').permission = 'read';
  await w.oak.outbox.pass();
  const rows = w.oak.rows();
  assert.deepEqual(rows.map((row) => [row.state, row.outcome.code]), [['refused', CODES.forbidden], ['refused', CODES.forbidden]]);
  assert.equal(w.sent({ to: 'tin', method: 'POST' }).length, 0);
  // The pairing allows it again: a gone caller's row is still refused.
  const z = world();
  z.ownQuince('c-other');
  legacy(z, slice(z, z.s1.id, 'in_progress'), { conversationId: 'c-other' });
  z.oak.db.prepare('DELETE FROM conversations WHERE id = ?').run('c-other');
  await z.oak.outbox.pass();
  assert.deepEqual(z.oak.rows().map((row) => [row.state, row.outcome.code]), [['refused', OUTBOX_CODES.callerGone]]);
  assert.equal(z.sent({ to: 'tin', path: PEER_PATHS.update_slice }).length, 0);
});

test('a 429 or no answer on replay keeps the row queued and stops that home for the pass', async () => {
  const w = world();
  w.ownQuince();
  legacy(w, slice(w, w.s1.id, 'in_progress'));
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  w.offline.add('tin');
  await w.oak.outbox.pass();
  w.offline.delete('tin');
  w.after.push((record, reply) => {
    if (record.path === PEER_PATHS.update_slice) Object.assign(reply, { status: 429, body: { ok: false, code: CODES.rateLimited, error: 'slow down' } });
  });
  await w.oak.outbox.pass();
  const rows = w.oak.rows();
  assert.deepEqual(rows.map((row) => [row.state, row.outcome, row.attempts]), [['queued', null, 2], ['queued', null, 0]]);
});

test('a 500 with a code on replay and on its same-id retry keeps the row queued and stops that home; the next answer applies it', async () => {
  const w = world();
  w.ownQuince();
  const first = legacy(w, slice(w, w.s1.id, 'in_progress'));
  legacy(w, slice(w, w.s2.id, 'in_progress'));
  w.before.push((record) => {
    if (record.path === PEER_PATHS.update_slice) throw remoteRelayHttpError({ name: 'tin-test' }, 500, { ok: false, code: CODES.internal, error: 'broken' });
  });
  await w.oak.outbox.pass();
  const sent = w.sent({ to: 'tin', path: PEER_PATHS.update_slice });
  assert.deepEqual(sent.map((row) => row.body.writeId), [first, first]);
  assert.deepEqual(w.oak.rows().map((row) => [row.state, row.outcome, row.attempts]), [['queued', null, 1], ['queued', null, 0]]);
  assert.deepEqual(w.oak.told('c-b'), []);
  w.before.length = 0;
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['applied', 'applied']);
  assert.equal(w.tin.slice(w.quince.id, 's1').state, 'in_progress');
  assert.deepEqual(w.oak.told('c-b'), []);
});

// ─── Expiry ──────────────────────────────────────────────────────────────────

test('a row past 14 days is expired and never sent; a held one too; the caller is told', async () => {
  const w = world();
  w.ownQuince();
  const queued = legacy(w, slice(w, w.s1.id, 'in_progress'));
  w.clock.now += PROJECT_OUTBOX_LIMITS.keepMs + 1;
  await w.oak.outbox.pass();
  const [row] = w.oak.rows();
  assert.deepEqual([row.state, row.outcome.code], ['expired', OUTBOX_CODES.expired]);
  assert.equal(w.sent({ path: PEER_PATHS.update_slice }).length, 0);
  const [told] = w.oak.told('c-b');
  assert.deepEqual(told.detail.rows.map((entry) => [entry.writeId, entry.outcome, entry.reason]), [[queued, 'expired', 'it waited 14 days']]);

  const h = world();
  h.ownQuince();
  legacy(h, slice(h, h.s1.id, 'in_progress'));
  const entry = h.oak.entry('tin');
  h.oak.entries.splice(h.oak.entries.indexOf(entry), 1);
  await h.oak.outbox.pass();
  assert.equal(h.oak.rows()[0].state, 'held');
  h.clock.now += 15 * DAY;
  await h.oak.outbox.pass();
  assert.equal(h.oak.rows()[0].state, 'expired');
});

test('a queue that gives a row up and refuses another in one pass is told once', async () => {
  const w = world();
  w.ownQuince();
  const old = legacy(w, slice(w, w.s1.id, 'in_progress'));
  w.clock.now += 10 * DAY;
  const late = legacy(w, slice(w, w.s2.id, 'in_progress'));
  const tin = w.tin.parts.service();
  tin.setSliceState(owner, w.quince.id, w.s2.id, { state: 'dropped', note: 'not this year' });
  w.clock.now += 5 * DAY;
  await w.oak.outbox.pass();
  assert.deepEqual(w.oak.rows().map((row) => row.state), ['expired', 'refused']);
  const told = w.oak.told('c-b');
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((row) => [row.writeId, row.outcome]), [[old, 'expired'], [late, 'refused']]);
});

test('a home that fails in a pass does not get another home\'s given-up rows told twice', async () => {
  const db = schemaDatabase();
  const clock = { now: Date.parse('2026-12-01T10:00:00.000Z') };
  const told = [];
  const outbox = createProjectOutbox({
    db, now: () => clock.now, setTimer: () => ({}), clearTimer: () => {}, logger: quiet,
    relayEvents: () => ({ recordProjectOutbox: (event) => told.push(event) }),
  });
  const add = (home, projectId, writeId) => outbox.enqueue({ home, projectId, writeId, action: 'update_slice', body: { args: {} }, conversationId: 'c-b' });
  add(IDS.elm, 'prj_h', 'w-h1');
  clock.now += PROJECT_OUTBOX_LIMITS.keepMs + 1;
  add(IDS.tin, 'prj_q', 'w-q1');
  add(IDS.elm, 'prj_l', 'w-l1');
  add(IDS.elm, 'prj_h', 'w-h2');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  outbox.setReplayer({
    replay: async (row) => {
      // tin's answer breaks the pass for tin; elm is still busy then.
      if (row.home_relay_id === IDS.tin) return { applied: true, status: 200, get done() { throw new Error('broken'); } };
      if (row.write_id === 'w-l1') await gate;
      return { applied: true, status: 200, done: [] };
    },
  });
  const pass = outbox.pass();
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  release();
  await pass;
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(told.map((event) => [event.detail.projectId, event.detail.rows.map((row) => [row.writeId, row.outcome])]), [['prj_h', [['w-h1', 'expired'], ['w-h2', 'applied']]]]);
});

test('a new project\'s queue is told by its key alone', async () => {
  const w = world({ levels: { oak: { projects: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  // An older OAR queued the create under the project's key.
  legacy(w, { project: 'walnut', create: true, name: 'Walnut Grove' }, { action: 'update_project', projectId: 'key:walnut', rights: ['projects'], maybeSent: true });
  assert.equal(w.oak.rows()[0].project_id, 'key:walnut');
  // Its key was taken there meanwhile: the replay is refused.
  w.tin.parts.service().createProject(owner, { key: 'walnut', name: 'Another Walnut' });
  await w.oak.outbox.pass();
  assert.equal(w.oak.rows()[0].state, 'refused');
  const [told] = w.oak.told('c-b');
  assert.deepEqual([told.detail.projectId, told.detail.projectKey], [null, 'walnut']);
  const line = buildRelayEventMessageText([told]);
  assert.match(line, /queued for project "walnut" on relay "tin-test"/);
  assert.doesNotMatch(line, /key:/);
  // The line says the same for a queue id kept as it was.
  const kept = buildRelayEventMessageText([{ ...told, detail: { ...told.detail, projectId: 'key:walnut', projectKey: null } }]);
  assert.match(kept, /queued for project "walnut" on relay "tin-test"/);
});

// ─── No card, no count ───────────────────────────────────────────────────────

test('a replay raises no card and is not counted by the rate limit', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  // Rows an older OAR left: one with the rights granted for it, a minute's
  // worth of others.
  legacy(w, { project: w.quince.id, slice: 's1', notes: 'one' }, { sliceRow: w.s1, rights: ['slices'], maybeSent: true });
  for (let index = 1; index < REMOTE_RELAY_LIMITS.writesPerMinute; index += 1) {
    legacy(w, slice(w, index % 2 ? w.s1.id : w.s2.id, index % 2 ? 'in_progress' : 'ready'));
  }
  const cards = w.oak.rightCards.length;
  const approvals = w.oak.approvals.length;
  w.clock.now += 61_000;
  await w.oak.outbox.pass();
  assert.equal(w.oak.rows().filter((row) => row.state === 'queued').length, 0);
  assert.equal(w.oak.rightCards.length, cards);
  assert.equal(w.oak.approvals.length, approvals);
  // A full minute's budget is still there.
  for (let index = 0; index < REMOTE_RELAY_LIMITS.writesPerMinute; index += 1) {
    const answer = await w.oak.run('update_slice', slice(w, w.s2.id, 'in_progress'));
    assert.notEqual(answer.status, 429, `write ${index + 1}`);
  }
});

// ─── The pieces ──────────────────────────────────────────────────────────────

test('a failure is unsent only before a connection, unsure after a send, moving for a project that moves; answers are none', () => {
  const offline = (detail) => new RemoteRelayError(CODES.offline, 'x', { detail });
  assert.equal(outboxFailure(offline('ECONNREFUSED')), 'unsent');
  assert.equal(outboxFailure(offline('ENOTFOUND')), 'unsent');
  assert.equal(outboxFailure(offline('timed out after 15 s')), 'unsure');
  assert.equal(outboxFailure(offline('ECONNRESET')), 'unsure');
  for (const status of [502, 503, 504]) assert.equal(outboxFailure(remoteRelayHttpError({ name: 'x' }, status, { ok: false })), 'unsure', String(status));
  assert.equal(outboxFailure(remoteRelayHttpError({ name: 'x' }, 503, { ok: false, code: E.moving })), 'moving');
  for (const status of [400, 403, 404, 409, 429, 500]) assert.equal(outboxFailure(remoteRelayHttpError({ name: 'x' }, status, { ok: false, code: 'X' })), null, String(status));
  assert.equal(outboxFailure(new Error('plain')), null);
  assert.equal(outboxReason('SOMETHING_NEW'), null);
  assert.equal(outboxReason(CODES.projectHomeOutdated), 'that relay runs an older OAR that does not check its version');
  assert.equal(outboxReason(E.claimed), 'another session holds the slice');
});

test('a row refused earlier in a queue is told once when the queue fails later in the same pass', async () => {
  const db = schemaDatabase();
  const told = [];
  let clock = Date.parse(AT);
  const outbox = createProjectOutbox({
    db,
    relayEvents: () => ({ recordProjectOutbox: (entry) => told.push(entry) }),
    now: () => clock,
    setTimer: () => ({}),
    clearTimer: () => {},
    logger: quiet,
  });
  // w-q0 is past its time, w-q1 is refused; the answer for w-q2 is not one
  // the queue can read.
  outbox.setReplayer({
    replay: async (row) => (row.write_id === 'w-q1' ? { applied: false, status: 409, code: E.transition } : null),
    relayName: () => 'tin-test',
  });
  const add = (writeId) => outbox.enqueue({ home: IDS.tin, projectId: 'prj_q', writeId, action: 'update_slice', body: { args: {}, sliceId: 'slc_a' }, conversationId: 'c-b' });
  add('w-q0');
  clock += PROJECT_OUTBOX_LIMITS.keepMs;
  add('w-q1');
  add('w-q2');
  clock += 1000;
  await outbox.pass();
  assert.equal(told.length, 1);
  assert.deepEqual(told[0].detail.rows.map((row) => [row.writeId, row.outcome]), [['w-q0', 'expired'], ['w-q1', 'refused']]);
  await outbox.pass();
  assert.equal(told.length, 1, 'told once, not again on the next pass');
});

test('a refused commit check is told with the words stored at the call; other codes, or none stored, keep the fixed reason', async () => {
  const db = schemaDatabase();
  const told = [];
  const outbox = createProjectOutbox({
    db,
    relayEvents: () => ({ recordProjectOutbox: (entry) => told.push(entry) }),
    now: () => Date.parse(AT),
    setTimer: () => ({}),
    clearTimer: () => {},
    logger: quiet,
  });
  const codes = { 'w-1': E.commitCheckFailed, 'w-2': E.transition, 'w-3': E.commitCheckFailed };
  outbox.setReplayer({ replay: async (row) => ({ applied: false, status: 409, code: codes[row.write_id] }), relayName: () => 'tin-test' });
  const commitCheck = { result: 'missing', remote: 'origin', ref: 'refs/remotes/origin/main', commit: 'a'.repeat(40), checkedAt: AT };
  const hint = 'The check read the checkout "/home/dev/src/quince" on this relay.';
  outbox.enqueue({ home: IDS.tin, projectId: 'prj_a', writeId: 'w-1', action: 'update_slice', body: { args: {}, sliceId: 'slc_a', commitCheck, hint }, conversationId: 'c-b' });
  outbox.enqueue({ home: IDS.tin, projectId: 'prj_b', writeId: 'w-2', action: 'update_slice', body: { args: {}, sliceId: 'slc_a', commitCheck, hint }, conversationId: 'c-b' });
  outbox.enqueue({ home: IDS.tin, projectId: 'prj_c', writeId: 'w-3', action: 'update_slice', body: { args: {}, sliceId: 'slc_a', commitCheck, hint: '' }, conversationId: 'c-b' });
  await outbox.pass();
  const reasons = Object.fromEntries(told.map((entry) => [entry.detail.rows[0].writeId, entry.detail.rows[0].reason]));
  assert.deepEqual(reasons, {
    'w-1': `the commit check failed. ${hint}`,
    'w-2': 'the slice is in another state now',
    'w-3': 'the commit check failed',
  });
});

test('telling a fate that throws ends no pass: the other queues are told and settled', async () => {
  const db = schemaDatabase();
  const tried = [];
  const warned = [];
  const outbox = createProjectOutbox({
    db,
    relayEvents: () => ({
      recordProjectOutbox: (entry) => {
        tried.push(entry.detail.projectId);
        if (entry.detail.projectId === 'prj_a') throw Object.assign(new Error('the event store is gone'), { code: 'SQLITE_BUSY' });
      },
    }),
    now: () => Date.parse(AT),
    setTimer: () => ({}),
    clearTimer: () => {},
    logger: { log() {}, warn: (line) => warned.push(String(line)) },
  });
  outbox.setReplayer({ replay: async () => ({ applied: false, status: 409, code: E.transition }), relayName: () => 'tin-test' });
  for (const projectId of ['prj_a', 'prj_b']) {
    outbox.enqueue({ home: IDS.tin, projectId, writeId: `w-${projectId}`, action: 'update_slice', body: { args: {}, sliceId: 'slc_a' }, conversationId: 'c-b' });
  }
  await outbox.pass();
  assert.deepEqual(tried.sort(), ['prj_a', 'prj_b']);
  const states = db.prepare('SELECT write_id, state FROM project_outbox ORDER BY seq').all().map((row) => [row.write_id, row.state]);
  assert.deepEqual(states, [['w-prj_a', 'refused'], ['w-prj_b', 'refused']]);
  assert.equal(warned.filter((line) => line.includes('not told') && line.includes('SQLITE_BUSY')).length, 1, warned.join('\n'));
});

test('the sweep arms only while rows wait, and a kick runs a pass soon', async () => {
  const db = schemaDatabase();
  const timers = [];
  const outbox = createProjectOutbox({ db, setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; }, clearTimer: () => {}, logger: quiet });
  const replayed = [];
  outbox.setReplayer({ replay: async (row) => { replayed.push(row.write_id); return { applied: true, status: 200, done: [] }; } });
  outbox.start();
  assert.deepEqual(timers, [], 'nothing waits: no timer');
  outbox.enqueue({ home: IDS.tin, projectId: 'prj_q', writeId: 'w-1', action: 'update_slice', body: { args: {} }, conversationId: 'c-b' });
  assert.deepEqual(timers.map((timer) => timer.ms), [PROJECT_OUTBOX_LIMITS.passMs]);
  outbox.kick();
  assert.deepEqual(timers.map((timer) => timer.ms), [PROJECT_OUTBOX_LIMITS.passMs, 0]);
  timers[1].fn();
  await outbox.pass();
  assert.deepEqual(replayed, ['w-1']);
  outbox.stop();

  // Rows a restart left waiting: start() arms the sweep and kicks at once.
  const booted = [];
  const again = createProjectOutbox({ db, setTimer: (fn, ms) => { booted.push(ms); return {}; }, clearTimer: () => {}, logger: quiet });
  db.prepare(`UPDATE project_outbox SET state = 'queued'`).run();
  again.start();
  assert.deepEqual(booted, [0, PROJECT_OUTBOX_LIMITS.passMs]);
});

// ─── The move sweep at the end of a pass ─────────────────────────────────────

function sweepOutbox(warned = []) {
  const db = schemaDatabase();
  const outbox = createProjectOutbox({ db, setTimer: () => ({}), clearTimer: () => {}, logger: { log() {}, warn: (line) => warned.push(String(line)) } });
  outbox.setReplayer({ replay: async () => ({ applied: true, status: 200, done: [] }) });
  const add = (writeId) => outbox.enqueue({ home: IDS.tin, projectId: 'prj_q', writeId, action: 'update_slice', body: { args: {} }, conversationId: 'c-b' });
  return { outbox, add };
}

test('a move sweep that throws before its first await ends no pass, and a drain still runs the rows', async () => {
  const warned = [];
  const { outbox, add } = sweepOutbox(warned);
  outbox.setMover({ open: () => true, sweep: () => { throw Object.assign(new Error('broken'), { code: 'SWEEP_BROKE' }); } });
  await outbox.pass();
  assert.equal(warned.filter((line) => line.includes('move sweep failed: SWEEP_BROKE')).length, 1, warned.join('\n'));
  add('w-1');
  assert.equal(await outbox.drain(IDS.tin, 'prj_q'), true);
  assert.equal(outbox.waiting(IDS.tin, 'prj_q'), 0);
});

test('a drain waits for the rows, not for a move-status a hanging peer holds up', async () => {
  const { outbox, add } = sweepOutbox();
  let release;
  const hang = new Promise((resolve) => { release = resolve; });
  let sweeps = 0;
  outbox.setMover({ open: () => true, sweep: async () => { sweeps += 1; await hang; } });
  const late = () => new Promise((resolve) => { setTimeout(() => resolve('late'), 1000); });
  // No pass runs: the drain's own pass delivers the row, its sweep hangs.
  add('w-1');
  assert.equal(await Promise.race([outbox.drain(IDS.tin, 'prj_q', 60_000), late()]), true);
  assert.equal(outbox.waiting(IDS.tin, 'prj_q'), 0);
  // The sweep still hangs: the next drain's rows run beside it.
  add('w-2');
  assert.equal(await Promise.race([outbox.drain(IDS.tin, 'prj_q', 60_000), late()]), true);
  assert.equal(outbox.waiting(IDS.tin, 'prj_q'), 0);
  assert.equal(sweeps, 1, 'one sweep at a time');
  // A whole pass still ends after its sweep.
  let ended = false;
  const whole = outbox.pass().then(() => { ended = true; });
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ended, false);
  release();
  await whole;
  assert.equal(ended, true);
});

test('update_project with a repository proposal whose answer is lost never waits in the queue: the outcome is unknown, read and retry', async () => {
  const w = world({ levels: { oak: { slices: 'always' } } });
  w.ownQuince();
  w.lose(PEER_PATHS.update_project);
  const answer = await w.oak.run('update_project', { project: w.quince.id, milestones: { add: [{ key: 'm3', title: 'Harvest' }] }, repo: 'https://example.com/quince.git', branch: 'main' });
  assertHomeOffline(answer, { unknown: w.sent({ path: PEER_PATHS.update_project })[0].body.writeId });
  assert.deepEqual(w.oak.rows(), []);
  // The home did file it; only its answer was lost.
  assert.equal(w.tin.parts.service().readProject(w.quince.id, { historyLimit: 0 }).project.repoProposal.url, 'https://example.com/quince.git');
  // Without a proposal the same loss does not wait either.
  const plain = await w.oak.run('update_project', { project: w.quince.id, milestones: { add: [{ key: 'm4', title: 'Storing' }] } });
  assertHomeOffline(plain, { unknown: w.sent({ path: PEER_PATHS.update_project }).at(-1).body.writeId });
  assert.deepEqual(w.oak.rows(), []);
});

test('a new project with a proposal whose answer is lost is not queued either', async () => {
  const w = world({ levels: { oak: { projects: 'always' } } });
  w.oak.unlock('c-b', 'tin');
  w.lose(PEER_PATHS.update_project);
  const answer = await w.oak.run('update_project', { relay: 'tin-test', project: 'walnut', create: true, name: 'Walnut', repo: 'https://example.com/walnut.git', branch: 'main' });
  assertHomeOffline(answer, { unknown: w.sent({ path: PEER_PATHS.update_project })[0].body.writeId });
  assert.deepEqual(w.oak.rows(), []);
});

// ─── External evidence on a paired home (update_slice repo) ─────────────────
//
// The caller's checker answers ok for any repository: a check of another
// repository that leaked into commitCheck would pass as the project's own.

const OWN_REPO = { url: 'https://example.test/quince.git', branch: 'main' };
const EXT = { repo: 'https://example.com/acme/tool.git', branch: 'main' };

// tin at tracker `level`, quince with its own repository, s1 implemented by c-other.
async function externalWorld(level = PROJECTS_WITH_EXTERNAL_EVIDENCE) {
  const w = world();
  const identity = w.tin.registry.selfIdentity();
  w.tin.registry.selfIdentity = () => ({ ...identity, remoteRelays: { ...identity.remoteRelays, projects: level } });
  w.ownQuince();
  w.ownQuince('c-other');
  w.tin.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify(OWN_REPO), w.quince.id);
  for (const state of ['in_progress', 'implemented']) {
    const extra = state === 'implemented' ? { commit: COMMIT, branch: 'main' } : {};
    // eslint-disable-next-line no-await-in-loop -- in order
    const answer = await w.oak.run('update_slice', slice(w, w.s1.id, state, extra), { conversationId: 'c-other' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  }
  return w;
}

const externalVerified = (w, extra = {}) => slice(w, w.s1.id, 'verified', { commit: COMMIT, check_note: 'ran its tests', ...EXT, ...extra });
const sentWrites = (w) => w.sent({ to: 'tin', method: 'POST', path: PEER_PATHS.update_slice });

// s1 as the home keeps it: never verified with a check of the project's own repository.
function assertNoOwnCheck(w) {
  const row = w.tin.slice(w.quince.id, 's1');
  assert.equal(row.commit_check, 'none', 'the project\'s commit check is untouched');
  assert.equal(row.commit_checked_at, null);
  if (row.verified_json) assert.equal(JSON.parse(row.verified_json).check, undefined, 'no own-repo check is stored');
  return row;
}

test('a paired verified with repo sends the other repository\'s check as externalCheck, never commitCheck; the home books it as evidence only', async () => {
  const w = await externalWorld();
  const answer = await w.oak.run('update_slice', externalVerified(w));
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.done[0].external, 'ok', JSON.stringify(answer.body));
  assert.equal(answer.body.commitCheck, undefined, 'not answered as the project\'s check');
  const [sent] = sentWrites(w).slice(-1);
  assert.equal(sent.body.externalCheck?.result, 'ok');
  assert.equal('commitCheck' in sent.body, false, JSON.stringify(sent.body));
  const row = assertNoOwnCheck(w);
  assert.equal(row.state, 'verified');
  const { check, ...external } = JSON.parse(row.verified_json).external;
  assert.deepEqual(external, { repo: EXT.repo, branch: 'main', note: 'ran its tests', checked: 'ok' });
  assert.deepEqual([check.result, check.relayId], ['ok', IDS.oak], 'the other repository\'s check is kept with the evidence');
  // No drift watch of the project's repository follows it.
  assert.deepEqual(w.oak.rows().filter((item) => item.kind === 'recheck'), []);
});

test('a home that drops repo and externalCheck (an older OAR past the level check) gets no pass: its own-repo verify has no commit check and is refused', async () => {
  const w = await externalWorld();
  w.before.push((record) => {
    if (record.path !== PEER_PATHS.update_slice || !record.body?.args) return;
    delete record.body.args.repo;
    delete record.body.args.branch;
    delete record.body.externalCheck;
  });
  const before = w.tin.history();
  const answer = await w.oak.run('update_slice', externalVerified(w));
  assert.notEqual(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.code, E.evidenceRequired, JSON.stringify(answer.body));
  assert.equal(w.tin.history(), before);
  assert.equal(assertNoOwnCheck(w).state, 'implemented');
});

test('a home never takes a commitCheck that comes with repo as the project\'s: booked unchecked, the own check untouched', async () => {
  const w = await externalWorld();
  w.before.push((record) => {
    if (record.path !== PEER_PATHS.update_slice || !record.body?.externalCheck) return;
    record.body.commitCheck = record.body.externalCheck;
    delete record.body.externalCheck;
  });
  const answer = await w.oak.run('update_slice', externalVerified(w));
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.done[0].external, 'unchecked', JSON.stringify(answer.body));
  const row = assertNoOwnCheck(w);
  assert.equal(JSON.parse(row.verified_json).external.checked, 'unchecked');
});

test('external evidence to a home on an older tracker is refused before it is sent; an offline home does not queue it', async () => {
  const w = await externalWorld(PROJECTS_WITH_EXTERNAL_EVIDENCE - 1);
  const before = w.tin.history();
  const posts = sentWrites(w).length;
  for (const args of [externalVerified(w), { project: w.quince.id, slice: w.s1.id, merged: { commit: COMMIT }, ...EXT }]) {
    // eslint-disable-next-line no-await-in-loop -- one after the other
    const answer = await w.oak.run('update_slice', args);
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.code, CODES.projectHomeOutdated);
    assert.match(answer.body.error, /older OAR that does not know evidence from another repository .*nothing was sent or changed/);
  }
  assert.equal(sentWrites(w).length, posts, 'nothing was sent');
  assert.equal(w.tin.history(), before);
  assert.equal(assertNoOwnCheck(w).state, 'implemented');

  const z = await externalWorld();
  z.offline.add('tin');
  assertHomeOffline(await z.oak.run('update_slice', externalVerified(z)));
  assert.deepEqual(z.oak.rows().filter((row) => row.kind === 'write'), [], 'never queued unsent');
});

test('a paired external write whose answer is lost is never queued: outcome unknown; the same-id retry carries externalCheck only', async () => {
  // implemented asks no right; repo is no field that may wait (mayQueueSlice), so nothing goes into the outbox.
  const w = world();
  const identity = w.tin.registry.selfIdentity();
  w.tin.registry.selfIdentity = () => ({ ...identity, remoteRelays: { ...identity.remoteRelays, projects: PROJECTS_WITH_EXTERNAL_EVIDENCE } });
  w.ownQuince();
  w.tin.db.prepare('UPDATE projects SET repo_json = ? WHERE id = ?').run(JSON.stringify(OWN_REPO), w.quince.id);
  assert.equal((await w.oak.run('update_slice', slice(w, w.s1.id, 'in_progress'))).status, 200);
  w.lose();
  const answer = await w.oak.run('update_slice', slice(w, w.s1.id, 'implemented', { commit: COMMIT, ...EXT }));
  const sent = sentWrites(w).slice(1);
  assertHomeOffline(answer, { unknown: sent[0].body.writeId });
  assert.deepEqual(w.oak.rows().filter((item) => item.kind === 'write'), [], 'never queued');
  assert.equal(sent.length, 2, 'sent and retried under one id');
  for (const item of sent) {
    assert.equal(item.body.writeId, sent[0].body.writeId);
    assert.equal(item.body.externalCheck?.result, 'ok');
    assert.equal('commitCheck' in item.body, false, JSON.stringify(item.body));
  }
  const s1 = assertNoOwnCheck(w);
  assert.equal(s1.state, 'implemented');
  assert.equal(JSON.parse(s1.implemented_json).external.checked, 'ok');
  assert.deepEqual(w.oak.rows().filter((item) => item.kind === 'recheck'), []);
});

test('a queued row with repo is replayed with its externalCheck and without a commitCheck, and refused unsent to a home on an older tracker', async () => {
  const w = await externalWorld();
  const check = await w.oak.parts.verifier().checkForVerify({ conversationId: 'c-b', repo: OWN_REPO, commit: COMMIT });
  assert.equal(check.result, 'ok');
  const id = legacy(w, externalVerified(w), { extra: { commitCheck: check, repo: OWN_REPO } });
  await w.oak.outbox.pass();
  const [sent] = sentWrites(w).filter((item) => item.body.writeId === id);
  assert.equal('commitCheck' in sent.body, false, JSON.stringify(sent.body));
  assert.equal(JSON.parse(assertNoOwnCheck(w).verified_json).external.checked, 'unchecked');
  assert.deepEqual(w.oak.rows().filter((item) => item.kind === 'recheck'), []);

  // A stored row's externalCheck goes out under its own key and is evidence only.
  const y = await externalWorld();
  const extCheck = await y.oak.parts.verifier().checkForVerify({ conversationId: 'c-b', repo: { url: EXT.repo, branch: EXT.branch }, commit: COMMIT });
  const kept = legacy(y, externalVerified(y), { extra: { externalCheck: extCheck } });
  await y.oak.outbox.pass();
  const [replayed] = sentWrites(y).filter((item) => item.body.writeId === kept);
  assert.equal(replayed.body.externalCheck?.result, 'ok');
  assert.equal('commitCheck' in replayed.body, false);
  assert.equal(JSON.parse(assertNoOwnCheck(y).verified_json).external.checked, 'ok');
  assert.deepEqual(y.oak.rows().filter((item) => item.kind === 'recheck'), []);

  const z = await externalWorld(PROJECTS_WITH_EXTERNAL_EVIDENCE - 1);
  const older = legacy(z, externalVerified(z), { extra: { commitCheck: check, repo: OWN_REPO } });
  await z.oak.outbox.pass();
  const [refused] = z.oak.rows().filter((item) => item.write_id === older);
  assert.deepEqual([refused.state, refused.outcome.code], ['refused', CODES.projectHomeOutdated]);
  assert.equal(sentWrites(z).filter((item) => item.body.writeId === older).length, 0, 'never sent');
  assert.equal(assertNoOwnCheck(z).state, 'implemented');
});

test('on a paired home repo naming the project\'s own repository, with or without a scheme, is refused before anything is checked or sent', async () => {
  const w = await externalWorld();
  const posts = sentWrites(w).length;
  for (const repo of ['example.test/quince.git', 'https://EXAMPLE.test/quince/', 'git@example.test:quince.git', 'quince']) {
    // eslint-disable-next-line no-await-in-loop -- one after the other
    const answer = await w.oak.run('update_slice', externalVerified(w, { repo }));
    assert.equal(answer.body.ok, false, repo);
    assert.match(JSON.stringify(answer.body), /own repository/, repo);
  }
  assert.equal(sentWrites(w).length, posts);
  assert.equal(assertNoOwnCheck(w).state, 'implemented');
});

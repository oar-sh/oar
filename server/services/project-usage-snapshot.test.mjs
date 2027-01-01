import test from 'node:test';
import assert from 'node:assert/strict';

import { IDS, PATHS, addConversation, owner, quiet, world } from './project-move-test-harness.mjs';
import { createProjectPage } from './project-page.mjs';
import { createProjectWarnings } from './project-warnings.mjs';
import { PROJECT_USAGE_ROWS_MAX } from './project-usage.mjs';
import {
  PROJECT_USAGE_SNAPSHOT_MAX_BYTES,
  USAGE_SNAPSHOT_FIELD,
  createCallSnapshots,
  readUsageSnapshot,
  takeCallSnapshot,
} from './project-usage-snapshot.mjs';

// A relay's usage of a project reaches the project's home with its project
// calls and with the home's background asking. Three relays in one process
// (project-move-test-harness.mjs): tin keeps "quince", oak and elm pair
// with it. Names invented.

const MARKER = 'never-crosses-marker';
const WEEK = '2026-11-30';

// A turn run on `relay` under a project kept on `home`.
function fileTurn(relay, { home, projectId, sliceId = null, turnId, input = 100, day = '2026-12-01' }) {
  relay.db.prepare(`INSERT INTO project_usage_turns
      (turn_id, run_id, model, home_relay_id, project_id, slice_id, provider, billing, at, day, input_tokens, filed_at)
    VALUES (?, 'run-1', 'composer-2', ?, ?, ?, 'cursor', '', ?, ?, ?, ?)`)
    .run(turnId, home, projectId, sliceId, `${day}T09:00:00.000Z`, day, input, `${day}T09:00:00.000Z`);
}

const usageOf = (input, turns = 1, sliceId = null) => ({
  since: '2026-12-01',
  rows: [{ sliceId, week: WEEK, provider: 'cursor', billing: '', inputTokens: input }],
  sliceTurns: [{ slices: [sliceId], turns }],
  weekTurns: [{ week: WEEK, turns }],
});

const kept = (relay, projectId) => relay.parts.usage().keptPeers(projectId);
const storedText = (relay) => JSON.stringify(relay.db.prepare('SELECT * FROM project_usage_peers ORDER BY project_id, relay_id').all());

// The home's own read_project, as a session on it gets it.
async function homeRead(w, name = 'tin') {
  const read = await w[name].run('read_project', { relay: 'this', project: 'quince' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  return read.body.usage;
}

const readBody = (w, snapshot, args = { project: w.quince.id }) => ({ args, [USAGE_SNAPSHOT_FIELD]: snapshot });

// ─── With a project call ─────────────────────────────────────────────────────

test('a project call carries the calling relay\'s usage: the home\'s totals rise without a page visit, and read_project names each relay\'s time', async () => {
  const w = world();
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-1', input: 100 });
  const before = await homeRead(w);
  assert.deepEqual([before.totals.turns, before.paired], [0, { count: 0, asOf: null, peers: [] }]);

  const read = await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id }, { conversationId: 'c-b' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const sent = w.sent(PATHS.read_project).at(-1).body[USAGE_SNAPSHOT_FIELD];
  assert.equal(sent.projectId, w.quince.id);
  assert.deepEqual(sent.usage.rows.map((row) => [row.sliceId, row.week, row.inputTokens]), [[w.s1.id, WEEK, 100]]);

  const at = new Date(w.clock.now).toISOString();
  assert.deepEqual(kept(w.tin, w.quince.id).map((entry) => [entry.relayId, entry.at, entry.usage.rows[0].inputTokens]), [[IDS.oak, at, 100]]);
  const after = await homeRead(w);
  assert.deepEqual([after.totals.turns, after.totals.inputTokens], [1, 100]);
  assert.deepEqual(after.paired, { count: 1, asOf: at, peers: [{ asOf: at }] });
  // No relay was asked for it.
  assert.equal(w.sent(PATHS.project_activity).length, 0);
});

test('the same snapshot again changes nothing but its time; a later one replaces it', async () => {
  const w = world();
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-1', input: 100 });
  const call = () => w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id }, { conversationId: 'c-b' });
  await call();
  const first = kept(w.tin, w.quince.id);
  const totals = (await homeRead(w)).totals;
  w.clock.now += 60_000;
  await call();
  const second = kept(w.tin, w.quince.id);
  assert.equal(second.length, 1);
  assert.deepEqual(second[0].usage, first[0].usage);
  assert.deepEqual((await homeRead(w)).totals, totals);
  assert.equal(second[0].at, new Date(w.clock.now).toISOString());
  assert.notEqual(second[0].at, first[0].at);
  // One more turn: the next call's snapshot stands for all of it, never added on top.
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-2', input: 7 });
  await call();
  const usage = await homeRead(w);
  assert.deepEqual([usage.totals.turns, usage.totals.inputTokens, usage.paired.count], [2, 107, 1]);
});

test('a write carries it too; a call by the project\'s key does once the home answered that key', async () => {
  const w = world();
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-1', input: 100 });
  const byKey = () => w.oak.run('read_project', { relay: 'tin-test', project: 'quince' }, { conversationId: 'c-b' });
  assert.equal((await byKey()).status, 200);
  assert.equal(USAGE_SNAPSHOT_FIELD in w.sent(PATHS.read_project).at(-1).body, false, 'the key\'s id is not known yet');
  assert.deepEqual(kept(w.tin, w.quince.id), []);
  assert.equal((await byKey()).status, 200);
  assert.equal(kept(w.tin, w.quince.id).length, 1);

  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-2', input: 5 });
  const write = await w.oak.run('update_slice', { relay: 'tin-test', project: w.quince.id, slice: 's2', state: 'in_progress' }, { conversationId: 'c-b' });
  assert.equal(write.status, 200, JSON.stringify(write.body));
  assert.equal(w.sent(PATHS.update_slice).at(-1).body[USAGE_SNAPSHOT_FIELD].projectId, w.quince.id);
  assert.equal(kept(w.tin, w.quince.id)[0].usage.rows[0].inputTokens, 105);
});

test('a relay without turns there sends none, and none while turns of the project are still filed under another relay', () => {
  const w = world();
  const snapshots = createCallSnapshots({ usage: () => w.oak.parts.usage(), db: () => w.oak.db });
  assert.deepEqual(snapshots.fieldFor(IDS.tin, w.quince.id), {});
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, turnId: 't-1' });
  assert.equal(snapshots.fieldFor(IDS.tin, w.quince.id)[USAGE_SNAPSHOT_FIELD].projectId, w.quince.id);
  // A key is known only as that home answered it.
  assert.deepEqual(snapshots.fieldFor(IDS.tin, 'quince'), {});
  snapshots.learn(IDS.elm, { id: w.quince.id, key: 'quince' });
  assert.deepEqual(snapshots.fieldFor(IDS.tin, 'quince'), {});
  snapshots.learn(IDS.tin, { id: w.quince.id, key: 'quince' });
  assert.equal(snapshots.fieldFor(IDS.tin, 'Quince')[USAGE_SNAPSHOT_FIELD].projectId, w.quince.id);
  assert.deepEqual(snapshots.fieldFor('', w.quince.id), {});
  // The project moved and a turn here still names the old relay.
  fileTurn(w.oak, { home: IDS.elm, projectId: w.quince.id, turnId: 't-2' });
  assert.deepEqual(snapshots.fieldFor(IDS.tin, w.quince.id), {});
  assert.deepEqual(snapshots.fieldFor(IDS.elm, w.quince.id), {});
  // One past the byte bound is not sent at all.
  const small = createCallSnapshots({ usage: () => w.elm.parts.usage(), db: () => w.elm.db, maxBytes: 10 });
  fileTurn(w.elm, { home: IDS.tin, projectId: w.quince.id, turnId: 't-3' });
  assert.deepEqual(small.fieldFor(IDS.tin, w.quince.id), {});
  for (let i = 0; i < 600; i += 1) snapshots.learn(IDS.tin, { id: `prj_${i}`, key: `key-${i}` });
  assert.equal(snapshots.knownSize(), 500);
});

test('turns held with a pending link under another relay do not stop the snapshot: it goes as if they were not there, and stops once that link is checked', () => {
  const w = world();
  const snapshots = createCallSnapshots({ usage: () => w.oak.parts.usage(), db: () => w.oak.db });
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, turnId: 't-1' });
  const alone = snapshots.fieldFor(IDS.tin, w.quince.id);
  assert.equal(alone[USAGE_SNAPSHOT_FIELD].projectId, w.quince.id);
  // A new session here inherited a link to the project under elm, which has not answered for it; its turn is filed and held.
  const link = { homeRelayId: IDS.elm, projectId: w.quince.id, sliceId: null };
  addConversation(w.oak.db, 'c-held');
  w.oak.refs.write('c-held', { ...link, unverified: true, inherited: true });
  w.oak.db.prepare(`INSERT INTO turn_token_usage (conversation_id, turn_id, run_id, model, provider, at, day, input_tokens, updated_at)
    VALUES ('c-held', 't-held', 'run-1', 'composer-2', 'cursor', '2026-12-01T09:00:00.000Z', '2026-12-01', 100, '2026-12-01T09:00:00.000Z')`).run();
  fileTurn(w.oak, { home: IDS.elm, projectId: w.quince.id, turnId: 't-held' });
  assert.deepEqual(snapshots.fieldFor(IDS.tin, w.quince.id), alone);
  // Checked: the project's turns are filed under two relays, and no snapshot goes to either.
  w.oak.refs.write('c-held', link);
  assert.deepEqual(snapshots.fieldFor(IDS.tin, w.quince.id), {});
  assert.deepEqual(snapshots.fieldFor(IDS.elm, w.quince.id), {});
});

// ─── What the home takes ─────────────────────────────────────────────────────

test('a snapshot is stored under the calling relay\'s own id only: a relay id in the body is not read, another relay\'s copy stays', async () => {
  const w = world();
  const elms = usageOf(900, 9, w.s1.id);
  w.tin.parts.usage().keepPeer(w.quince.id, IDS.elm, elms, w.clock.now - 60_000);
  const elmBefore = kept(w.tin, w.quince.id);
  const reply = await w.tin.peerFrom('oak', 'read_project', {
    ...readBody(w, { projectId: w.quince.id, relayId: IDS.elm, usage: { ...usageOf(5), relayId: IDS.elm } }),
    relayId: IDS.elm,
    origin: { relayId: IDS.elm, conversationId: 'c-a', hops: 1 },
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const now = kept(w.tin, w.quince.id);
  assert.deepEqual(now.map((entry) => [entry.relayId, entry.usage.rows[0].inputTokens]).sort(), [[IDS.elm, 900], [IDS.oak, 5]].sort());
  assert.deepEqual(now.find((entry) => entry.relayId === IDS.elm), elmBefore[0]);
  assert.equal(storedText(w.tin).includes('"relayId"'), false);
});

test('a snapshot is stored only for the project the call named and was answered for', async () => {
  const w = world();
  const tin = w.tin.service();
  tin.createProject(owner, { key: 'pear', name: 'Pear Walk', repo: null });
  const pear = tin.readProject('pear').project;
  const none = () => assert.equal(storedText(w.tin), '[]');

  // Named quince, filed under pear: not stored anywhere.
  const other = await w.tin.peerFrom('oak', 'read_project', readBody(w, { projectId: pear.id, usage: usageOf(5) }));
  assert.equal(other.status, 200);
  none();
  // A project this relay does not keep.
  const unknown = await w.tin.peerFrom('oak', 'read_project', readBody(w, { projectId: 'prj_nowhere', usage: usageOf(5) }, { project: 'prj_nowhere' }));
  assert.notEqual(unknown.status, 200);
  none();
  // A call without a project (the list).
  const list = await w.tin.peerFrom('oak', 'list_projects', { args: {}, [USAGE_SNAPSHOT_FIELD]: { projectId: w.quince.id, usage: usageOf(5) } });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  none();
  // The home takes no calls from other relays.
  w.tin.inbound = false;
  const closed = await w.tin.peerFrom('oak', 'read_project', readBody(w, { projectId: w.quince.id, usage: usageOf(5) }));
  assert.notEqual(closed.status, 200);
  none();
  w.tin.inbound = true;
  // A write its pairing does not allow: refused, and its snapshot with it.
  w.tin.entry('oak').permission = 'read';
  const write = await w.tin.peerFrom('oak', 'update_slice', {
    args: { project: w.quince.id, slice: 's2', state: 'in_progress' }, writeId: 'oak-write-1', projectRightsAllowed: [], origin: { relayId: IDS.oak, conversationId: 'c-b', hops: 1 },
    [USAGE_SNAPSHOT_FIELD]: { projectId: w.quince.id, usage: usageOf(5) },
  });
  assert.equal(write.status, 403, JSON.stringify(write.body));
  none();
  // The same relay's allowed read stores it.
  const read = await w.tin.peerFrom('oak', 'read_project', readBody(w, { projectId: w.quince.id, usage: usageOf(5) }));
  assert.equal(read.status, 200);
  assert.deepEqual(kept(w.tin, w.quince.id).map((entry) => entry.relayId), [IDS.oak]);
});

test('takeCallSnapshot says why it stored nothing, and never throws', () => {
  const w = world();
  const base = { usage: w.tin.parts.usage(), service: w.tin.service(), relayId: IDS.oak, args: { project: 'quince' }, reply: { status: 200, body: {} }, logger: quiet };
  const take = (snapshot, extra = {}) => takeCallSnapshot({ ...base, body: { [USAGE_SNAPSHOT_FIELD]: snapshot }, ...extra });
  const good = { projectId: w.quince.id, usage: usageOf(5) };
  assert.equal(takeCallSnapshot({ ...base, body: { args: {} } }), null);
  assert.deepEqual(take(good, { reply: { status: 403, body: {} } }), { stored: false, reason: 'call_refused' });
  assert.deepEqual(take(good, { args: {} }), { stored: false, reason: 'no_project' });
  assert.deepEqual(take(good, { relayId: '' }), { stored: false, reason: 'unavailable' });
  assert.deepEqual(take(good, { usage: null }), { stored: false, reason: 'unavailable' });
  assert.deepEqual(take({ ...good, projectId: 'prj_other' }), { stored: false, reason: 'other_project' });
  assert.deepEqual(take(good, { args: { project: 'no-such-key' } }), { stored: false, reason: 'unavailable' });
  for (const bad of [null, 'text', [], {}, { projectId: w.quince.id }, { projectId: 'quince', usage: usageOf(5) }, { projectId: w.quince.id, usage: { rows: 'many' } }]) {
    assert.deepEqual(take(bad), { stored: false, reason: 'invalid' }, JSON.stringify(bad));
  }
  assert.equal(storedText(w.tin), '[]');
  assert.deepEqual(take(good), { stored: true });
  assert.deepEqual(take(good, { service: { readProject() { throw new Error('broken'); } } }), { stored: false, reason: 'unavailable' });
});

test('a snapshot keeps ids, counts, token and cost numbers and days only: titles, prompts and paths in it never reach the store', async () => {
  const w = world();
  const loud = {
    since: '2026-12-01',
    title: MARKER,
    prompt: MARKER,
    rows: [{ sliceId: w.s1.id, week: WEEK, provider: 'cursor', billing: '', inputTokens: 5, outputTokens: 2, cacheTokens: 1, costUsd: 0.5, title: MARKER, prompt: MARKER, path: `/home/dev/${MARKER}`, model: MARKER }],
    sliceTurns: [{ slices: [w.s1.id], turns: 1, title: MARKER }],
    weekTurns: [{ week: WEEK, turns: 1, note: MARKER }],
    sessions: [{ sliceId: w.s1.id, conversationId: 'c-b', title: MARKER, workspace: `/home/dev/${MARKER}`, lastPrompt: MARKER }],
    cards: [{ question: MARKER }],
  };
  const reply = await w.tin.peerFrom('oak', 'read_project', readBody(w, { projectId: w.quince.id, usage: loud, title: MARKER }));
  assert.equal(reply.status, 200);
  const text = storedText(w.tin);
  assert.equal(text.includes(MARKER), false);
  assert.equal(text.includes('/home/dev'), false);
  const [entry] = kept(w.tin, w.quince.id);
  assert.deepEqual(Object.keys(entry.usage).sort(), ['rows', 'sessions', 'since', 'sliceTurns', 'weekTurns']);
  assert.deepEqual(entry.usage.rows, [{ sliceId: w.s1.id, week: WEEK, provider: 'cursor', billing: '', inputTokens: 5, outputTokens: 2, cacheTokens: 1, costUsd: 0.5, costIncomplete: false }]);
  assert.deepEqual(entry.usage.sessions, [{ sliceId: w.s1.id, conversationId: 'c-b' }]);
  // The call's own answer is the plain read, with or without one.
  const plain = await w.tin.peerFrom('oak', 'read_project', { args: { project: w.quince.id } });
  assert.deepEqual(Object.keys(reply.body).sort(), Object.keys(plain.body).sort());
  assert.equal(JSON.stringify(reply.body).includes(MARKER), false);
});

test('a snapshot past the bounds is refused whole: nothing of it is stored and the last one stays', async () => {
  const w = world();
  const good = await w.tin.peerFrom('oak', 'read_project', readBody(w, { projectId: w.quince.id, usage: usageOf(5) }));
  assert.equal(good.status, 200);
  const before = storedText(w.tin);
  const row = (i, extra = {}) => ({ sliceId: `slc_${i}`, week: WEEK, provider: 'cursor', billing: '', inputTokens: 1_000_000, ...extra });
  const many = (count, extra) => Array.from({ length: count }, (_, i) => row(i, extra));
  const oversized = {
    rows: { ...usageOf(5), rows: many(PROJECT_USAGE_ROWS_MAX + 1) },
    sliceTurns: { ...usageOf(5), sliceTurns: Array.from({ length: PROJECT_USAGE_ROWS_MAX + 1 }, (_, i) => ({ slices: [`slc_${i}`], turns: 1 })) },
    weekTurns: { ...usageOf(5), weekTurns: Array.from({ length: PROJECT_USAGE_ROWS_MAX + 1 }, () => ({ week: WEEK, turns: 1 })) },
    sessions: { ...usageOf(5), sessions: Array.from({ length: PROJECT_USAGE_ROWS_MAX + 1 }, (_, i) => ({ sliceId: null, conversationId: `c-${i}` })) },
    bytes: { ...usageOf(5), rows: many(PROJECT_USAGE_ROWS_MAX, { padding: 'x'.repeat(2000) }) },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversized.bytes)) > PROJECT_USAGE_SNAPSHOT_MAX_BYTES);
  for (const [what, usage] of Object.entries(oversized)) {
    assert.equal(readUsageSnapshot({ projectId: w.quince.id, usage }).refused, what === 'bytes' ? 'too_large' : 'too_many_rows', what);
    const reply = await w.tin.peerFrom('oak', 'read_project', readBody(w, { projectId: w.quince.id, usage }));
    assert.equal(reply.status, 200, what);
    assert.equal(storedText(w.tin), before, what);
  }
  assert.ok(w.tin.logs.some((line) => line.includes('usage snapshot was refused whole: too_many_rows')));
  // Exactly at the row bound it is taken.
  assert.equal(readUsageSnapshot({ projectId: w.quince.id, usage: { ...usageOf(5), rows: many(PROJECT_USAGE_ROWS_MAX) } }).usage.rows.length, PROJECT_USAGE_ROWS_MAX);
  assert.equal(readUsageSnapshot({ projectId: w.quince.id, usage: usageOf(5) }, { maxBytes: 10 }).refused, 'too_large');
});

// ─── The background pull ─────────────────────────────────────────────────────

test('the sweep asks the paired relays for every open project: the totals rise with no page opened', async () => {
  const w = world();
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-1', input: 40 });
  fileTurn(w.elm, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-2', input: 2 });
  await w.tin.parts.warnings().sweepOnce();
  const asked = w.sent(PATHS.project_activity);
  assert.deepEqual(asked.map((row) => [row.from, row.to, row.body.args.projectId]).sort(), [['tin', 'elm', w.quince.id], ['tin', 'oak', w.quince.id]]);
  assert.deepEqual(kept(w.tin, w.quince.id).map((entry) => [entry.relayId, entry.usage.rows[0].inputTokens]).sort(), [[IDS.elm, 2], [IDS.oak, 40]].sort());
  const usage = await homeRead(w);
  assert.deepEqual([usage.totals.turns, usage.totals.inputTokens, usage.paired.count], [2, 42, 2]);
  assert.deepEqual(usage.paired.peers.map((peer) => Object.keys(peer)), [['asOf'], ['asOf']]);
  w.tin.parts.stop();
});

test('the sweep asks with the page\'s asking and its checks: a one-way pairing, a relay that refused this one\'s key and an offline one are not asked', async () => {
  const w = world();
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, turnId: 't-1' });
  fileTurn(w.elm, { home: IDS.tin, projectId: w.quince.id, turnId: 't-2' });
  w.tin.entry('oak').peerTokenState = 'unlisted';
  w.tin.entry('elm').lastStatus = 'unauthorized';
  await w.tin.parts.warnings().sweepOnce();
  assert.deepEqual(w.sent(PATHS.project_activity), []);
  assert.deepEqual(kept(w.tin, w.quince.id), []);
  w.tin.parts.stop();
});

test('the sweep does not ask an offline relay, and a relay that takes no calls from this one answers nothing', async () => {
  const w = world();
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, turnId: 't-1' });
  fileTurn(w.elm, { home: IDS.tin, projectId: w.quince.id, turnId: 't-2' });
  w.tin.entry('elm').lastStatus = 'offline';
  w.oak.inbound = false;
  await w.tin.parts.warnings().sweepOnce();
  // oak is asked like the page asks it, refuses there, and nothing is stored.
  assert.deepEqual(w.sent(PATHS.project_activity).map((row) => row.to), ['oak']);
  assert.deepEqual(kept(w.tin, w.quince.id), []);
  assert.equal((await homeRead(w)).paired.count, 0);
  w.tin.parts.stop();
});

test('the sweep hands every open project to the same gatherer the page uses, asking; a draft, an archived or a moving project is left out', async () => {
  const w = world();
  const tin = w.tin.service();
  tin.createProject(owner, { key: 'pear', name: 'Pear Walk', repo: null, state: 'draft' });
  const calls = [];
  const warnings = createProjectWarnings({
    parts: w.tin.parts,
    gather: () => ({ gather: async (projectId, options) => { calls.push([projectId, options]); return []; } }),
    now: () => w.clock.now,
    logger: quiet,
  });
  await warnings.sweepOnce();
  assert.deepEqual(calls, [[w.quince.id, { ask: true }]]);
  // Without a gatherer (no paired relays set up) the sweep still runs.
  await createProjectWarnings({ parts: w.tin.parts, now: () => w.clock.now, logger: quiet }).sweepOnce();
  w.tin.parts.stop();
});

// ─── A relay that is no longer paired ────────────────────────────────────────

test('unpairing keeps the relay\'s last usage: marked unpaired in read_project and on the page payload, and still in the totals', async () => {
  const w = world();
  fileTurn(w.tin, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-0', input: 1 });
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-1', input: 40 });
  await w.oak.run('read_project', { relay: 'tin-test', project: w.quince.id }, { conversationId: 'c-b' });
  const paired = await homeRead(w);
  const at = paired.paired.asOf;
  assert.deepEqual([paired.totals.turns, paired.totals.inputTokens, paired.paired.peers], [2, 41, [{ asOf: at }]]);

  // The person removes oak on tin.
  w.tin.entries.splice(w.tin.entries.indexOf(w.tin.entry('oak')), 1);
  const read = await homeRead(w);
  assert.deepEqual([read.totals.turns, read.totals.inputTokens], [2, 41]);
  assert.deepEqual(read.paired, { count: 1, asOf: at, peers: [{ asOf: at, unpaired: true }] });

  const page = createProjectPage({ parts: w.tin.parts, gather: (projectId, options) => w.tin.parts.gather().gather(projectId, options) });
  const shown = await page.read('quince', { ask: true, usage: true });
  assert.deepEqual([shown.usage.totals.turns, shown.usage.totals.inputTokens], [2, 41]);
  assert.deepEqual(shown.unpairedUsage.map((entry) => [entry.relayId, entry.asOf, entry.unpaired, entry.usage.turns, entry.usage.inputTokens]), [[IDS.oak, at, true, 1, 40]]);
  assert.deepEqual(shown.activity.map((entry) => entry.relayId || entry.id), ['self', IDS.elm]);
  assert.equal(kept(w.tin, w.quince.id).find((entry) => entry.relayId === IDS.oak).unpaired, true);

  // The usage read (the page's 📈) says a relay is asleep; the page's own read leaves that as it was.
  w.tin.entry('elm').lastStatus = 'offline';
  const elmOf = (body) => body.activity.find((entry) => entry.relayId === IDS.elm).reachable;
  assert.equal(elmOf(await page.read('quince', { usage: true })), false);
  assert.equal(elmOf(await page.read('quince')), true);
  w.tin.parts.stop();
});

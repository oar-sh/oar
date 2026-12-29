import test from 'node:test';
import assert from 'node:assert/strict';

import { IDS, IMPORT, PATHS, assertMoved, quiet, world } from './project-move-test-harness.mjs';
import { RemoteRelayError } from './remote-relay-client.mjs';
import { PROJECT_USAGE_ROWS_MAX } from './project-usage.mjs';
import {
  REPOINT_STATES,
  USAGE_PEERS_MOVE_MAX,
  checkUsagePeers,
  createUsageRepoint,
  exportUsagePeers,
  holdsCarried,
  landUsagePeers,
} from './project-usage-move.mjs';

// A project's usage across a move: the old home's copies go with the export,
// and the other relays repoint what they keep when the new home asks. Three
// relays in one process (project-move-test-harness.mjs): tin keeps "quince"
// and moves it to elm; oak pairs with both. Names invented.

const MARKER = 'never-crosses-marker';
const WEEK = '2026-11-30';
const GONE = 'relay-gone-id';
const AT = '2026-12-01T09:30:00.000Z';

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
const homes = (relay, projectId) => relay.db.prepare('SELECT turn_id, home_relay_id FROM project_usage_turns WHERE project_id = ? ORDER BY turn_id').all(projectId).map((row) => [row.turn_id, row.home_relay_id]);

async function homeRead(w, name) {
  const read = await w[name].run('read_project', { relay: 'this', project: 'quince' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  return read.body.usage;
}

const activity = (w, from, to, args) => w[to].peerFrom(from, 'project_activity', { args: { projectId: w.quince.id, homeRelayId: IDS[from], ...args } });

// tin's own turn, oak's and elm's kept answers, and one of a relay tin no longer pairs with.
function counted(w) {
  const usage = w.tin.parts.usage();
  fileTurn(w.tin, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-tin', input: 10 });
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-oak', input: 40 });
  fileTurn(w.elm, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-elm', input: 2 });
  usage.keepPeer(w.quince.id, IDS.oak, usageOf(40, 1, w.s1.id), Date.parse(AT));
  usage.keepPeer(w.quince.id, IDS.elm, usageOf(2, 1, w.s1.id), Date.parse(AT));
  usage.keepPeer(w.quince.id, GONE, usageOf(3, 1, w.s1.id), Date.parse(AT));
  usage.markPeers(w.quince.id, [IDS.oak, IDS.elm]);
}

// ─── The move carries the copies ─────────────────────────────────────────────

test('a move keeps the totals: the old home\'s own part and its kept answers land on the new home, an unpaired relay\'s still marked; the old home drops them', async () => {
  const w = world();
  counted(w);
  const before = await homeRead(w, 'tin');
  assert.deepEqual([before.totals.turns, before.totals.inputTokens, before.paired.count], [4, 55, 3]);

  await w.move();
  assertMoved(w);
  const sent = w.sent(IMPORT)[0].body.export.usagePeers;
  assert.deepEqual(sent.map((entry) => entry.relayId).sort(), [GONE, IDS.elm, IDS.oak, IDS.tin].sort());
  assert.deepEqual(Object.keys(sent.find((entry) => entry.relayId === GONE)).sort(), ['at', 'relayId', 'unpairedAt', 'usage']);

  const after = await homeRead(w, 'elm');
  assert.deepEqual([after.totals.turns, after.totals.inputTokens], [4, 55]);
  // elm's own turns count from its rows now; the others from the carried answers, each with its time.
  assert.deepEqual(homes(w.elm, w.quince.id), [['t-elm', IDS.elm]]);
  assert.equal(after.paired.count, 3);
  assert.deepEqual(after.paired.peers.filter((peer) => peer.unpaired), [{ asOf: AT, unpaired: true }]);
  assert.equal(JSON.stringify(after.paired).includes('relay-'), false);
  assert.deepEqual(after.paired.peers.map((peer) => Object.keys(peer).filter((key) => key !== 'unpaired')), [['asOf'], ['asOf'], ['asOf']]);
  assert.deepEqual(kept(w.elm, w.quince.id).map((entry) => [entry.relayId, !!entry.unpaired]).sort(), [[GONE, true], [IDS.oak, false], [IDS.tin, false]].sort());
  // tin keeps none of it, and its own turns name elm.
  assert.deepEqual(kept(w.tin, w.quince.id), []);
  assert.deepEqual(homes(w.tin, w.quince.id), [['t-tin', IDS.elm]]);
});

test('an import that is refused stores no usage on the new home, and the old home keeps its copies', async () => {
  const w = world();
  counted(w);
  w.elm.service().createProject({ kind: 'person' }, { key: 'quince', name: 'Another Quince', repo: null });
  await assert.rejects(w.move());
  assert.deepEqual(kept(w.elm, w.quince.id), []);
  assert.equal(kept(w.tin, w.quince.id).length, 3);
  assert.deepEqual(homes(w.tin, w.quince.id), [['t-tin', IDS.tin]]);
});

// ─── The peers repoint ───────────────────────────────────────────────────────

test('after a move the new home\'s asking makes a third relay repoint: its turns and session refs name the new home and its answer is whole', async () => {
  const w = world();
  counted(w);
  w.oak.refs.write('c-b', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
  await w.move();
  // A turn oak ran after its last answer to tin.
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-oak-2', input: 5 });
  assert.deepEqual(homes(w.oak, w.quince.id), [['t-oak', IDS.tin], ['t-oak-2', IDS.tin]]);

  await w.elm.parts.gather().gather(w.quince.id, { ask: true });
  const asked = Object.fromEntries(w.sent(PATHS.project_activity).map((row) => [row.to, row.body.args]));
  assert.deepEqual([asked.oak.homeRelayId, asked.oak.movedFrom], [IDS.elm, IDS.tin]);
  assert.equal('movedFrom' in asked.tin, false, 'the old home has nothing to repoint');
  // oak asked tin, which named elm; then everything it keeps follows.
  assert.ok(w.sent(PATHS.read_project).some((row) => row.from === 'oak' && row.to === 'tin' && row.body.args.project === w.quince.id));
  assert.deepEqual(homes(w.oak, w.quince.id), [['t-oak', IDS.elm], ['t-oak-2', IDS.elm]]);
  assert.equal(w.oak.refs.count({ homeRelayId: IDS.elm, projectId: w.quince.id }), 1);
  assert.equal(w.oak.refs.count({ homeRelayId: IDS.tin, projectId: w.quince.id }), 0);
  const usage = await homeRead(w, 'elm');
  assert.deepEqual([usage.totals.turns, usage.totals.inputTokens], [5, 60]);
  // Asked again there is nothing left to do, and oak's later calls carry its snapshot to elm.
  const again = await activity(w, 'elm', 'oak', { movedFrom: IDS.tin });
  assert.equal(again.body.repoint, 'none');
  w.elm.parts.stop();
});

test('until a relay has repointed the new home keeps the carried copy, not a partial answer', async () => {
  const w = world();
  counted(w);
  await w.move();
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-oak-2', input: 5 });
  // oak cannot reach tin to confirm the move.
  w.offline.add('tin');
  await w.elm.parts.gather().gather(w.quince.id, { ask: true });
  assert.deepEqual(homes(w.oak, w.quince.id), [['t-oak', IDS.tin], ['t-oak-2', IDS.tin]]);
  const held = kept(w.elm, w.quince.id).find((entry) => entry.relayId === IDS.oak);
  assert.deepEqual([held.at, held.usage.rows[0].inputTokens], [AT, 40]);
  const usage = await homeRead(w, 'elm');
  assert.deepEqual([usage.totals.turns, usage.totals.inputTokens], [4, 55]);
  const pending = await activity(w, 'elm', 'oak', { movedFrom: IDS.tin });
  assert.equal(pending.body.repoint, 'pending');
  // tin is back: the next asking is confirmed.
  w.offline.delete('tin');
  const done = await activity(w, 'elm', 'oak', { movedFrom: IDS.tin });
  assert.deepEqual([done.status, done.body.repoint], [200, 'done']);
  assert.deepEqual(done.body.usage.rows.map((row) => row.inputTokens), [45]);
  w.elm.parts.stop();
});

test('a repoint is taken only from the project\'s new home: the old home must name exactly the asking relay', async () => {
  const w = world();
  counted(w);
  w.oak.refs.write('c-b', { homeRelayId: IDS.tin, projectId: w.quince.id, sliceId: w.s1.id });
  const untouched = () => {
    assert.deepEqual(homes(w.oak, w.quince.id), [['t-oak', IDS.tin]]);
    assert.equal(w.oak.refs.count({ homeRelayId: IDS.tin, projectId: w.quince.id }), 1);
  };
  // No move happened: tin still answers for the project.
  const early = await activity(w, 'elm', 'oak', { movedFrom: IDS.tin });
  assert.deepEqual([early.status, early.body.repoint], [200, 'refused']);
  assert.deepEqual(early.body.usage?.rows || [], [], 'nothing of the old home\'s project is answered to it');
  untouched();
  // A relay asks in another's name: refused before anything is read.
  const forged = await w.oak.peerFrom('elm', 'project_activity', { args: { projectId: w.quince.id, homeRelayId: IDS.tin, movedFrom: IDS.tin } });
  assert.notEqual(forged.status, 200);
  untouched();

  await w.move();
  // The old home claims it back (it names elm as the one it moved from): elm still answers for the project.
  fileTurn(w.oak, { home: IDS.elm, projectId: w.quince.id, turnId: 't-oak-elm', input: 1 });
  const back = await activity(w, 'tin', 'oak', { movedFrom: IDS.elm });
  assert.deepEqual([back.status, back.body.repoint], [200, 'refused']);
  assert.deepEqual(homes(w.oak, w.quince.id), [['t-oak', IDS.tin], ['t-oak-elm', IDS.elm]]);
});

test('the asked relay follows only a move it can confirm: old home unpaired, on hold, naming another relay or another project, or not answering', async () => {
  const w = world();
  fileTurn(w.oak, { home: IDS.tin, projectId: w.quince.id, turnId: 't-oak', input: 40 });
  const moved = (details) => new RemoteRelayError('PROJECT_MOVED', 'the project moved to another relay', { status: 409, remoteBody: { ok: false, code: 'PROJECT_MOVED', details } });
  const calls = [];
  const state = async (answer, { entries = w.oak.entries, relayId = IDS.elm, movedFrom = IDS.tin } = {}) => {
    const repoint = createUsageRepoint({
      parts: w.oak.parts,
      registry: { list: () => entries },
      client: { request: async (entry, method, path, options) => { calls.push([entry.relayId, method, path, options.body]); return answer(); } },
      projectRefs: w.oak.refs,
      logger: quiet,
    });
    return repoint.answer({ relayId, projectId: w.quince.id, movedFrom });
  };
  const named = (homeRelayId, projectId = w.quince.id) => () => { throw moved({ projectId, homeRelayId }); };
  const still = () => assert.deepEqual(homes(w.oak, w.quince.id), [['t-oak', IDS.tin]]);

  assert.equal(await state(named(IDS.oak)), 'refused');
  assert.equal(await state(named('relay-other-id')), 'refused');
  assert.equal(await state(named(IDS.elm, 'prj_other')), 'refused');
  assert.equal(await state(() => { throw moved(null); }), 'refused');
  assert.equal(await state(() => { throw new RemoteRelayError('PROJECT_NOT_FOUND', 'no such project', { status: 404, remoteBody: { ok: false, code: 'PROJECT_NOT_FOUND' } }); }), 'refused');
  assert.equal(await state(async () => ({ ok: true, project: { id: w.quince.id } })), 'refused');
  assert.equal(await state(() => { throw new RemoteRelayError('REMOTE_RELAY_OFFLINE', 'not reachable'); }), 'pending');
  assert.deepEqual(calls.at(-1), [IDS.tin, 'POST', PATHS.read_project, { args: { project: w.quince.id } }]);
  still();
  // Not asked at all: the old home or the caller is not a pairing in good standing here.
  const asked = calls.length;
  assert.equal(await state(named(IDS.elm), { entries: w.oak.entries.filter((entry) => entry.relayId !== IDS.tin) }), 'refused');
  assert.equal(await state(named(IDS.elm), { entries: w.oak.entries.map((entry) => (entry.relayId === IDS.tin ? { ...entry, identityHold: true } : entry)) }), 'refused');
  assert.equal(await state(named(IDS.elm), { entries: w.oak.entries.map((entry) => (entry.relayId === IDS.elm ? { ...entry, identityHold: true } : entry)) }), 'refused');
  assert.equal(await state(named(IDS.elm), { relayId: 'relay-other-id' }), 'refused');
  assert.equal(await state(named(IDS.elm), { movedFrom: IDS.elm }), 'none');
  assert.equal(calls.length, asked);
  still();
  // The old home names the asking relay: done, once.
  assert.equal(await state(named(IDS.elm)), 'done');
  assert.deepEqual(homes(w.oak, w.quince.id), [['t-oak', IDS.elm]]);
  assert.equal(await state(named(IDS.elm)), 'none');
});

// ─── Moved twice before a relay followed ─────────────────────────────────────

const FIRST = 'relay-first-id';

// oak still files under the first home; the project went from there to tin
// and on to elm, which asks. Each test builds its own world: `ask(trail)`
// answers elm's asking with the earlier homes answering as `trail` says.
function movedTwice() {
  const w = world();
  fileTurn(w.oak, { home: FIRST, projectId: w.quince.id, turnId: 't-oak', input: 40 });
  const moved = (homeRelayId) => new RemoteRelayError('PROJECT_MOVED', 'the project moved to another relay', { status: 409, remoteBody: { ok: false, code: 'PROJECT_MOVED', details: { projectId: w.quince.id, homeRelayId } } });
  const pairedWith = (...ids) => [...w.oak.entries, ...ids.map((relayId) => ({ ...w.oak.entry('tin'), relayId, name: `${relayId}-test` }))];
  const lines = [];
  const calls = [];
  const ask = (trail, entries = pairedWith(FIRST)) => createUsageRepoint({
    parts: w.oak.parts,
    registry: { list: () => entries },
    client: { request: async (entry) => { calls.push(entry.relayId); return trail[entry.relayId](); } },
    projectRefs: w.oak.refs,
    logger: { log() {}, warn: (line) => lines.push(line) },
  }).answer({ relayId: IDS.elm, projectId: w.quince.id, movedFrom: IDS.tin });
  const to = (homeRelayId) => () => { throw moved(homeRelayId); };
  const turns = () => homes(w.oak, w.quince.id);
  // Refused: nothing of oak's changed, and the log says once why.
  const refusedFor = (why) => {
    assert.deepEqual(turns(), [['t-oak', FIRST]]);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes(`a moved project is not followed, its usage stays with the relay that kept it before: ${why}`), lines[0]);
  };
  return { w, ask, to, pairedWith, calls, lines, turns, refusedFor };
}

const NOT_TRACED = 'the move could not be traced to the asking relay';
const NOT_READ = 'a relay that kept the project before is not one this relay reads projects on';

test('a project that moved twice before a relay followed: each earlier home confirms the next up to the asking relay, the relay\'s turns follow, and asked again there is nothing left', async () => {
  const { ask, to, calls, lines, turns } = movedTwice();
  assert.equal(await ask({ [FIRST]: to(IDS.tin), [IDS.tin]: to(IDS.elm) }), 'done');
  assert.deepEqual(calls, [FIRST, IDS.tin]);
  assert.deepEqual(turns(), [['t-oak', IDS.elm]]);
  assert.equal(await ask({}), 'none');
  assert.deepEqual(calls, [FIRST, IDS.tin]);
  assert.deepEqual(lines, []);
});

test('moved twice, a trail that leads back to a home already asked: refused after each home was asked once', async () => {
  const { ask, to, calls, refusedFor } = movedTwice();
  assert.equal(await ask({ [FIRST]: to(IDS.tin), [IDS.tin]: to(FIRST) }), 'refused');
  assert.deepEqual(calls, [FIRST, IDS.tin]);
  refusedFor(NOT_TRACED);
});

test('moved twice, a trail that ends at another relay than the asking one: refused', async () => {
  const { ask, to, calls, refusedFor } = movedTwice();
  assert.equal(await ask({ [FIRST]: to(IDS.tin), [IDS.tin]: to('relay-other-id') }), 'refused');
  assert.deepEqual(calls, [FIRST, IDS.tin]);
  refusedFor(NOT_READ);
});

test('moved five times, every home confirming the next: refused after four homes were asked', async () => {
  const { ask, to, pairedWith, calls, refusedFor } = movedTwice();
  const far = ['relay-far-1-id', 'relay-far-2-id', 'relay-far-3-id', 'relay-far-4-id'];
  assert.equal(await ask({ [FIRST]: to(far[0]), [far[0]]: to(far[1]), [far[1]]: to(far[2]), [far[2]]: to(far[3]), [far[3]]: to(IDS.elm) }, pairedWith(FIRST, ...far)), 'refused');
  assert.deepEqual(calls, [FIRST, far[0], far[1], far[2]]);
  refusedFor(NOT_TRACED);
});

test('moved twice, the middle home still answers for the project: its move is not confirmed, refused', async () => {
  const { ask, to, calls, refusedFor } = movedTwice();
  assert.equal(await ask({ [FIRST]: to(IDS.tin), [IDS.tin]: async () => ({ ok: true }) }), 'refused');
  assert.deepEqual(calls, [FIRST, IDS.tin]);
  refusedFor('a relay that kept the project before does not confirm the move');
});

test('moved twice, the middle home does not answer: pending, nothing changed and nothing refused', async () => {
  const { ask, to, calls, lines, turns } = movedTwice();
  assert.equal(await ask({ [FIRST]: to(IDS.tin), [IDS.tin]: () => { throw new RemoteRelayError('REMOTE_RELAY_OFFLINE', 'not reachable'); } }), 'pending');
  assert.deepEqual(calls, [FIRST, IDS.tin]);
  assert.deepEqual(turns(), [['t-oak', FIRST]]);
  assert.deepEqual(lines, []);
});

test('moved twice, the first home is not paired here: refused and said in the log, nobody asked', async () => {
  const { w, ask, calls, lines, refusedFor } = movedTwice();
  assert.equal(await ask({}, w.oak.entries), 'refused');
  assert.deepEqual(calls, []);
  assert.match(lines[0], /a moved project is not followed, its usage stays with the relay that kept it before: a relay that kept the project before is not one this relay reads projects on/);
  refusedFor(NOT_READ);
});

test('moved twice, the asking relay is not one the asked relay reads projects on: refused, nobody asked', async () => {
  const { ask, to, pairedWith, calls, refusedFor } = movedTwice();
  assert.equal(await ask({ [FIRST]: to(IDS.tin), [IDS.tin]: to(IDS.elm) }, pairedWith(FIRST).filter((entry) => entry.relayId !== IDS.elm)), 'refused');
  assert.deepEqual(calls, []);
  refusedFor('the asking relay is not one this relay reads projects on');
});

test('a relay that cannot follow a second move keeps its turns where they are, and the new home keeps the usage the moves carried', async () => {
  const w = world();
  counted(w);
  await w.move();
  // oak never followed an earlier move: its turns still name a home before tin, one it is not paired with.
  w.oak.db.prepare('UPDATE project_usage_turns SET home_relay_id = ? WHERE project_id = ?').run(FIRST, w.quince.id);
  fileTurn(w.oak, { home: FIRST, projectId: w.quince.id, sliceId: w.s1.id, turnId: 't-oak-2', input: 5 });

  await w.elm.parts.gather().gather(w.quince.id, { ask: true });
  assert.equal(w.sent(PATHS.project_activity).find((row) => row.to === 'oak').body.args.movedFrom, IDS.tin);
  const answered = await activity(w, 'elm', 'oak', { movedFrom: IDS.tin });
  assert.deepEqual([answered.status, answered.body.repoint], [200, 'refused']);
  assert.ok(w.oak.logs.some((line) => line.includes('a moved project is not followed')));
  assert.deepEqual(homes(w.oak, w.quince.id), [['t-oak', FIRST], ['t-oak-2', FIRST]]);
  // The copy the move carried stays, with its time; the totals are those of the move.
  const held = kept(w.elm, w.quince.id).find((entry) => entry.relayId === IDS.oak);
  assert.deepEqual([held.at, held.usage.rows[0].inputTokens], [AT, 40]);
  const usage = await homeRead(w, 'elm');
  assert.deepEqual([usage.totals.turns, usage.totals.inputTokens], [4, 55]);
  w.elm.parts.stop();
});

// ─── The carried list ────────────────────────────────────────────────────────

test('the export lists the old home\'s own part and its kept answers; the new home reads only usage fields, each relay once, within the bounds', () => {
  const w = world();
  counted(w);
  const usage = w.tin.parts.usage();
  const list = exportUsagePeers(usage, { projectId: w.quince.id, selfRelayId: IDS.tin, at: AT });
  assert.deepEqual(list.map((entry) => [entry.relayId, entry.at, entry.usage.rows[0].inputTokens, !!entry.unpairedAt]).sort(), [
    [GONE, AT, 3, true], [IDS.elm, AT, 2, false], [IDS.oak, AT, 40, false], [IDS.tin, AT, 10, false],
  ].sort());
  assert.deepEqual(exportUsagePeers(null, { projectId: w.quince.id, selfRelayId: IDS.tin, at: AT }), []);
  assert.deepEqual(exportUsagePeers(w.elm.parts.usage(), { projectId: w.quince.id, selfRelayId: IDS.elm, at: AT }), []);

  const good = { relayId: IDS.oak, at: AT, usage: usageOf(40) };
  const loud = { relayId: 'relay-loud-id', at: AT, title: MARKER, usage: { ...usageOf(1), prompt: MARKER, rows: [{ ...usageOf(1).rows[0], path: `/home/dev/${MARKER}` }] } };
  const checked = checkUsagePeers([
    good,
    { ...good, usage: usageOf(999) },
    loud,
    null,
    'text',
    { relayId: '', at: AT, usage: usageOf(1) },
    { relayId: 'x'.repeat(201), at: AT, usage: usageOf(1) },
    { relayId: 'relay-no-time-id', at: 'yesterday', usage: usageOf(1) },
    { relayId: 'relay-junk-id', at: AT, usage: { junk: true } },
    { relayId: 'relay-big-id', at: AT, usage: { ...usageOf(1), rows: Array.from({ length: PROJECT_USAGE_ROWS_MAX + 1 }, () => usageOf(1).rows[0]) } },
    { relayId: GONE, at: AT, unpairedAt: AT, usage: usageOf(3) },
    { relayId: 'relay-mark-id', at: AT, unpairedAt: MARKER, usage: usageOf(3) },
  ], w.quince.id);
  assert.deepEqual(checked.map((entry) => [entry.relayId, entry.usage.rows[0].inputTokens, entry.unpairedAt]), [
    [IDS.oak, 40, undefined], ['relay-loud-id', 1, undefined], [GONE, 3, AT], ['relay-mark-id', 3, undefined],
  ]);
  assert.equal(JSON.stringify(checked).includes(MARKER), false);
  assert.deepEqual(checkUsagePeers(undefined, w.quince.id), []);
  assert.deepEqual(checkUsagePeers({ relayId: IDS.oak }, w.quince.id), []);
  const many = Array.from({ length: USAGE_PEERS_MOVE_MAX + 5 }, (_, i) => ({ relayId: `relay-${i}-id`, at: AT, usage: usageOf(1) }));
  assert.equal(checkUsagePeers(many, w.quince.id).length, USAGE_PEERS_MOVE_MAX);
});

test('landing stores each carried answer under its relay, never one under the new home\'s own id, and a newer answer held there stays', () => {
  const w = world();
  const usage = w.elm.parts.usage();
  const newer = '2026-12-01T09:45:00.000Z';
  usage.keepPeer(w.quince.id, IDS.oak, usageOf(77), Date.parse(newer));
  const stored = landUsagePeers(usage, {
    projectId: w.quince.id,
    selfRelayId: IDS.elm,
    peers: [
      { relayId: IDS.oak, at: AT, usage: usageOf(40) },
      { relayId: IDS.elm, at: AT, usage: usageOf(2) },
      { relayId: IDS.tin, at: AT, usage: usageOf(10) },
      { relayId: GONE, at: AT, unpairedAt: AT, usage: usageOf(3) },
    ],
  });
  assert.equal(stored, 2);
  assert.deepEqual(kept(w.elm, w.quince.id).map((entry) => [entry.relayId, entry.at, entry.usage.rows[0].inputTokens, entry.unpairedAt]).sort(), [
    [GONE, AT, 3, AT], [IDS.oak, newer, 77, undefined], [IDS.tin, AT, 10, undefined],
  ].sort());
  assert.equal(landUsagePeers(null, { projectId: w.quince.id, selfRelayId: IDS.elm, peers: [] }), 0);
  assert.equal(landUsagePeers(usage, { projectId: w.quince.id, selfRelayId: IDS.elm, peers: null }), 0);
});

test('holdsCarried: a relay that has not followed the move does not replace its carried copy', () => {
  assert.deepEqual(REPOINT_STATES, ['none', 'done', 'pending', 'refused']);
  const full = usageOf(5);
  const empty = { since: null, rows: [], sliceTurns: [], weekTurns: [] };
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', repoint: 'pending', usage: full }), true);
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', repoint: 'refused', usage: full }), true);
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', repoint: 'done', usage: full }), false);
  // An answer without usage never replaces the carried copy, whatever the relay says.
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', repoint: 'none', usage: empty }), true);
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', repoint: 'done', usage: empty }), true);
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', repoint: 'none', usage: full }), false);
  // A relay that does not say (an older one, or the old home before its commit) with nothing to show.
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', usage: empty }), true);
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', repoint: 'made-up', usage: null }), true);
  assert.equal(holdsCarried({ movedFrom: 'relay-a-id', usage: full }), false);
  // A project that never moved: every answer counts as it comes.
  assert.equal(holdsCarried({ movedFrom: null, usage: empty }), false);
  assert.equal(holdsCarried({}), false);
});

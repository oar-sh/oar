import test from 'node:test';
import assert from 'node:assert/strict';

import { REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PROJECT_MOVE_PATHS } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { MOVE_WAIT_CASES, PROJECTS_WITH_OFFERS, PROJECT_MOVE_ERRORS as MOVE, PROJECT_MOVE_LIMITS, exportOf, moveBytes, newMoveId } from './project-move.mjs';
import { MOVE_NOTE_CHARS, PROJECT_MOVE_KIND, moveNote } from './project-move-offer.mjs';
import {
  MOVE_ACCEPTED_TEXT, MOVE_AWAITING_TEXT, MOVE_LEASED_TEXT, MOVE_TOO_OLD_TEXT, MOVE_UNPAIRED_TEXT, MOVE_UNRESOLVED_TEXT, unresolvedMoveText,
} from './project-settings.mjs';
import { remoteRelayHttpError } from './remote-relay-client.mjs';
import {
  IDS, IMPORT, MINUTE, STATUS,
  assertMoved, assertStayed, expressMissing, owner, refusal, refusedConnection, timedOut, world,
} from './project-move-test-harness.mjs';

const CHECK = REMOTE_RELAY_PROJECT_MOVE_PATHS.move_check;

// tin moves quince to elm, which keeps it as an offer: the card waits.
async function offered(w) {
  const answer = await w.move();
  assert.deepEqual(answer, { ok: true, projectId: w.quince.id, moveId: answer.moveId, toRelayId: IDS.elm, state: 'moving', awaiting: 'owner' });
  return answer.moveId;
}

// The import request tin would send for quince, as an older tin sends it too.
function importBody(w, moveId = newMoveId()) {
  return { moveId, toRelayId: IDS.elm, export: exportOf(w.tin.service().moves.rowsOf(w.quince.id), IDS.tin) };
}

const cancel = (w, options) => w.tin.parts.move().cancelMove(owner, 'quince', options);
// tin no longer lists elm (the pairing is gone on tin), and back.
const unpairOnTin = (w) => {
  const entry = w.tin.entry('elm');
  w.tin.entries = w.tin.entries.filter((item) => item !== entry);
  return () => { w.tin.entries.push(entry); };
};
const sentSteps = (w) => w.sent(CHECK).map((row) => row.body.step);
// A cancel with force (as an older page sends it) is refused like any other:
// the words the person sees say why, and tin stays moving.
async function refusedForced(w, { text, ...details }) {
  const error = await cancel(w, { withdraw: true, force: true }).then(() => assert.fail('cancelled here'), (caught) => caught);
  refusal(MOVE.unresolved, details)(error);
  assert.equal(unresolvedMoveText(error), text);
  assert.equal(error.details.forceable, undefined);
  assert.equal(w.tin.service().readProject('quince').project.moving, true);
  assert.equal(w.tin.moves().find((row) => row.direction === 'out').state, 'moving');
  return error;
}

// ─── Accept and Refuse ──────────────────────────────────────────────────────

test('a move to a relay with the card waits for its person: one Inbox card, nothing lands, tin stays moving', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  assert.equal(w.elm.count('projects', w.quince.id), 0);
  assert.equal(w.tin.service().readProject('quince').project.moving, true);
  assert.deepEqual(w.offers('elm').map((row) => [row.move_id, row.from_relay_id, row.project_id, row.project_key]), [[moveId, IDS.tin, w.quince.id, 'quince']]);
  const [item] = w.elm.parts.move().offerItems();
  assert.deepEqual(item, {
    id: moveId,
    kind: PROJECT_MOVE_KIND,
    status: 'pending',
    question: 'Project Quince Orchard is moving here from tin-test',
    projectId: w.quince.id,
    projectKey: 'quince',
    projectName: 'Quince Orchard',
    fromRelay: { relayId: IDS.tin, name: 'tin-test', paired: true },
    createdAt: item.createdAt,
  });
  // The page on tin says it waits for that person, not that it is stuck.
  assert.equal(w.tin.parts.move().moveState(w.quince.id).awaiting, 'owner');
  // Resolve now only asks: the card stays.
  await assert.rejects(cancel(w), (error) => refusal(MOVE.unresolved, { case: MOVE_WAIT_CASES.owner })(error) && unresolvedMoveText(error) === MOVE_AWAITING_TEXT);
  assert.equal(w.offers('elm').length, 1);
  // The export is in no log line.
  assert.ok(w.elm.logs.every((line) => !line.includes('Quince') && !line.includes('export')), w.elm.logs.join('\n'));
});

test('Accept: elm asks tin first, imports, tells tin; tin commits; the offer row goes with its export', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  const answer = await w.answer('elm', moveId, 'accept');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual([answer.body.decision, answer.body.projectId, answer.body.key], ['accept', w.quince.id, 'quince']);
  assertMoved(w);
  assert.deepEqual(sentSteps(w), ['accept', 'decided']);
  assert.deepEqual(w.offers('elm'), []);
  assert.deepEqual(w.elm.parts.move().offerItems(), []);
  assert.deepEqual(w.elm.moves().map((row) => [row.direction, row.state]), [['in', 'imported']]);
  const out = w.tin.moves().find((row) => row.direction === 'out');
  assert.equal(out.state, 'committed');
  assert.ok(out.lease_until > new Date(w.clock.now).toISOString(), 'the Accept held the move open');
  // Answered already.
  const again = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([again.status, again.body.code], [409, MOVE.decided]);
});

test('Refuse ends it on both sides with the reason, clipped and cleaned; tin shows it in its history and takes writes again', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  const reason = `Not\u0007 here\u2028 please.\n${'x'.repeat(700)}`;
  const answer = await w.answer('elm', moveId, 'refuse', reason);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const kept = moveNote(reason);
  assert.equal(kept.length, MOVE_NOTE_CHARS);
  assert.ok(kept.startsWith('Not here please.\n'));
  assertStayed(w);
  assert.deepEqual(w.offers('elm'), []);
  assert.deepEqual(w.elm.moves().map((row) => [row.direction, row.state, row.code, row.note]), [['in', 'refused', MOVE.refused, kept]]);
  // elm told tin: tin asked move-status itself and cleared.
  assert.deepEqual(sentSteps(w), ['decided']);
  const end = w.tin.db.prepare(`SELECT after_json FROM project_history WHERE action = 'project.move_end'`).get();
  assert.deepEqual(JSON.parse(end.after_json), { moveId, toRelayId: IDS.elm, code: MOVE.refused, note: kept });
  assert.equal(w.tin.moves().find((row) => row.direction === 'out').note, kept);
  // That move id is refused on elm for good.
  const late = await w.elm.peerFrom('tin', 'import_project', importBody(w, moveId));
  assert.equal(late.status, 409);
});

test('Refuse while tin sleeps: tin learns it at its next pass, with the reason', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  w.offline.add('tin');
  const answer = await w.answer('elm', moveId, 'refuse', 'Wrong relay');
  assert.equal(answer.status, 200);
  assert.equal(w.tin.service().readProject('quince').project.moving, true);
  w.offline.delete('tin');
  w.clock.now += 20 * MINUTE;
  await w.tin.mover().sweep();
  assertStayed(w);
  const end = w.tin.db.prepare(`SELECT after_json FROM project_history WHERE action = 'project.move_end'`).get();
  assert.equal(JSON.parse(end.after_json).note, 'Wrong relay');
});

test('Accept while tin cannot be asked: refused, the card stays; once tin answers, Accept goes through', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  w.offline.add('tin');
  const answer = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([answer.status, answer.body.code], [409, MOVE.unresolved]);
  assert.equal(w.offers('elm').length, 1);
  assert.equal(w.elm.count('projects', w.quince.id), 0);
  w.offline.delete('tin');
  assert.equal((await w.answer('elm', moveId, 'accept')).status, 200);
  assertMoved(w);
});

test('Accept while tin refuses paired relays (its inbound switch off, or a scope its pairing lacks): the card stays and says why', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  w.tin.inbound = false;
  const off = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([off.status, off.body.code, off.body.details], [409, MOVE.unresolved, { code: CODES.inboundDisabled }]);
  assert.equal(off.body.error, 'The relay the project comes from does not take requests from paired relays right now. Try again later; the card stays.');
  w.tin.inbound = true;
  w.fault(CHECK, (record) => remoteRelayHttpError(w.elm.entry(record.to), 403, { ok: false, code: CODES.peerScope, error: 'not for this pairing' }));
  const scope = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([scope.status, scope.body.code, scope.body.details], [409, MOVE.unresolved, { code: CODES.peerScope }]);
  assert.match(scope.body.error, /^The relay the project comes from does not let this relay ask about the move\./);
  assert.equal(w.offers('elm').length, 1);
  assert.equal(w.elm.count('projects', w.quince.id), 0);
  assert.equal((await w.answer('elm', moveId, 'accept')).status, 200);
  assertMoved(w);
});

test('Accept finds a key elm took meanwhile: the move is refused with that code, the card goes, tin clears', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  w.elm.service().createProject(owner, { key: 'quince', name: 'Another quince' });
  const answer = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([answer.status, answer.body.code], [409, E.keyTaken]);
  assert.deepEqual(w.offers('elm'), []);
  assertStayed(w);
});

// ─── Withdraw; nothing cancels here alone ────────────────────────────────────────

test('Cancel move withdraws the card: elm ends the offer and refuses the move id for good; tin takes writes again', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  const answer = await cancel(w, { withdraw: true }).catch((error) => error);
  assert.equal(answer.code, MOVE.refused);
  assert.deepEqual([answer.details.reason, answer.details.code], ['target_refused', MOVE.withdrawn]);
  assertStayed(w);
  assert.deepEqual(w.offers('elm'), []);
  assert.deepEqual(w.elm.parts.move().offerItems(), []);
  assert.deepEqual(w.elm.moves().map((row) => [row.state, row.code]), [['refused', MOVE.withdrawn]]);
  assert.equal(w.sent(STATUS).at(-1).body.withdraw, true);
  const accept = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([accept.status, accept.body.code], [409, MOVE.decided]);
});

test('withdraw racing Accept: the withdrawal lands between elm\'s check and its import; the import finds no offer, nothing is on two relays', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  let raced = null;
  w.after.push(async (record) => {
    if (record.path !== CHECK || record.body.step !== 'accept' || raced) return;
    raced = await cancel(w, { withdraw: true }).catch((error) => error);
  });
  const answer = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([answer.status, answer.body.code], [409, MOVE.decided]);
  assert.equal(raced.details.code, MOVE.withdrawn);
  assertStayed(w);
});

test('pairing gone: a forced cancel is refused and says why, tin stays moving; paired again, Cancel move withdraws the card', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  const repair = unpairOnTin(w);
  await refusedForced(w, { text: MOVE_UNPAIRED_TEXT, case: MOVE_WAIT_CASES.unpaired, leased: undefined });
  await assert.rejects(cancel(w, { withdraw: true }), refusal(MOVE.unresolved, { case: MOVE_WAIT_CASES.unpaired }));
  assert.deepEqual(w.tin.db.prepare(`SELECT action FROM project_history WHERE action = 'project.move_end'`).all(), []);
  // tin's peer gate refuses elm while unpaired there: the card stays.
  const early = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([early.status, early.body.code], [409, MOVE.unresolved]);
  assert.equal(w.offers('elm').length, 1);
  repair();
  await assert.rejects(cancel(w, { withdraw: true }), refusal(MOVE.refused, { reason: 'target_refused', code: MOVE.withdrawn }));
  assertStayed(w);
  assert.deepEqual(w.offers('elm'), []);
  const end = w.tin.db.prepare(`SELECT after_json FROM project_history WHERE action = 'project.move_end'`).get();
  assert.deepEqual(JSON.parse(end.after_json), { moveId, toRelayId: IDS.elm, code: MOVE.withdrawn });
});

test('lease: once elm\'s Accept held the move, a forced cancel is refused, also with the pairing gone and the lease over; elm\'s answer ends it', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  const held = await w.tin.peerFrom('elm', 'move_check', { moveId, step: 'accept' });
  assert.deepEqual([held.status, held.body.state], [200, 'moving']);
  const repair = unpairOnTin(w);
  const leasing = await refusedForced(w, { text: MOVE_LEASED_TEXT, case: MOVE_WAIT_CASES.unpaired, leased: true });
  assert.ok(leasing.details.leaseUntil);
  w.clock.now += PROJECT_MOVE_LIMITS.leaseMs + MINUTE;
  // Over, the lease still says elm may have imported: the project stays moving on tin.
  await refusedForced(w, { text: MOVE_ACCEPTED_TEXT, case: MOVE_WAIT_CASES.unpaired, leaseUntil: undefined, leased: true });
  await assert.rejects(cancel(w, { withdraw: true }), refusal(MOVE.unresolved, { leased: true }));
  repair();
  assert.equal((await w.answer('elm', moveId, 'accept')).status, 200);
  assertMoved(w);
});

test('too old (no move-status path on elm): a forced cancel is refused and says why; once elm answers, it never took it and the move is cancelled', async () => {
  const w = world();
  // The import never reaches elm; tin cannot tell, so it asks move-status.
  w.fault(IMPORT, timedOut());
  w.fault(STATUS, expressMissing(STATUS), { times: 2 });
  assert.equal((await w.move()).state, 'moving');
  await refusedForced(w, { text: MOVE_TOO_OLD_TEXT, case: MOVE_WAIT_CASES.tooOld, leased: undefined });
  w.fault(STATUS, expressMissing(STATUS));
  await assert.rejects(cancel(w, { withdraw: true }), refusal(MOVE.unresolved, { case: MOVE_WAIT_CASES.tooOld }));
  assert.equal(w.tin.service().readProject('quince').project.moving, true);
  // elm, updated, answers: it never got the move.
  await assert.rejects(cancel(w, { withdraw: true }), refusal(MOVE.refused, { reason: 'target_refused' }));
  assertStayed(w);
});

test('elm took the import, its answer lost and then no answer: a forced cancel is refused and says why; elm\'s answer then moves it', async () => {
  const w = world();
  w.fault(IMPORT, timedOut(), { after: true });
  w.fault(STATUS, timedOut(), { times: 2 });
  assert.equal((await w.move()).state, 'moving');
  assert.equal(w.elm.count('projects', w.quince.id), 1);
  await refusedForced(w, { text: MOVE_UNRESOLVED_TEXT, case: MOVE_WAIT_CASES.noAnswer, leased: undefined });
  const answer = await cancel(w, { withdraw: true });
  assert.deepEqual([answer.state, answer.homeRelayId], ['moved', IDS.elm]);
  assertMoved(w);
});

// ─── Older relays, and delivery twice ───────────────────────────────────────

test('an older target (no Accept card): at_once imports there at once, no card, no move-check; refuse changes nothing', async () => {
  const older = (offers) => {
    const w = world({ offers });
    w.elm.identity.remoteRelays.projects = PROJECTS_WITH_OFFERS - 1;
    return w;
  };
  const w = older(false);
  const answer = await w.tin.mover({ olderTarget: 'at_once' }).moveProject(owner, 'quince', { toRelayId: IDS.elm });
  assert.equal(answer.state, 'moved');
  assertMoved(w);
  assert.equal(w.sent(CHECK).length, 0);

  const v = older(true);
  await assert.rejects(v.tin.mover({ olderTarget: 'refuse' }).moveProject(owner, 'quince', { toRelayId: IDS.elm }), refusal(MOVE.refused, { reason: 'too_old' }));
  assert.equal(v.sent(IMPORT).length, 0);
  assert.deepEqual(v.tin.moves(), []);
  assertStayed(v);
});

test('an older source (no move-check path, polling move-status): elm keeps the card, Accept imports, move-status then answers imported', async () => {
  const w = world({ offers: true });
  const body = importBody(w);
  const first = await w.elm.peerFrom('tin', 'import_project', body);
  assert.deepEqual([first.status, first.body.offered, first.body.imported], [200, true, undefined]);
  const asked = await w.elm.peerFrom('tin', 'move_status', { moveId: body.moveId });
  assert.deepEqual([asked.body.state, asked.body.code], ['offered', undefined]);
  w.tin.identity.remoteRelays.projects = PROJECTS_WITH_OFFERS - 1;
  w.fault(CHECK, expressMissing(CHECK), { times: 2 });
  const answer = await w.answer('elm', body.moveId, 'accept');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.elm.count('projects', w.quince.id), 1);
  const after = await w.elm.peerFrom('tin', 'move_status', { moveId: body.moveId });
  assert.equal(after.body.state, 'imported');
});

test('a missing move-check page alone moves nothing: tin\'s identity must show an older OAR; while it shows move-check, or does not answer, the card stays', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  const kept = () => {
    assert.equal(w.offers('elm').length, 1);
    assert.equal(w.elm.count('projects', w.quince.id), 0);
    assert.equal(w.tin.service().readProject('quince').project.moving, true);
  };
  // tin shows move-check in its identity: that page is not tin's.
  w.fault(CHECK, expressMissing(CHECK));
  const shown = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([shown.status, shown.body.code], [409, MOVE.unresolved]);
  kept();
  // tin's identity does not answer: no import on a guess.
  w.fault(CHECK, expressMissing(CHECK));
  w.fault('/api/relay/identity', refusedConnection());
  const away = await w.answer('elm', moveId, 'accept');
  assert.deepEqual([away.status, away.body.code], [409, MOVE.unresolved]);
  // Nor when its identity is missing or names no tracker.
  w.fault(CHECK, expressMissing(CHECK));
  w.fault('/api/relay/identity', expressMissing('/api/relay/identity'));
  assert.equal((await w.answer('elm', moveId, 'accept')).status, 409);
  w.fault(CHECK, expressMissing(CHECK));
  w.tin.identity = { ...w.tin.identity, remoteRelays: { protocol: 1, inbound: true } };
  assert.equal((await w.answer('elm', moveId, 'accept')).status, 409);
  kept();
  // tin back as it is: Accept asks move-check and goes through.
  w.tin.identity = { ...w.tin.identity, remoteRelays: { protocol: 1, inbound: true, projects: PROJECTS_WITH_OFFERS } };
  assert.equal((await w.answer('elm', moveId, 'accept')).status, 200);
  assertMoved(w);
});

test('delivery twice: the same move id is answered offered again, with one card; a newer move of the project ends the older offer', async () => {
  const w = world({ offers: true });
  const body = importBody(w);
  await w.elm.peerFrom('tin', 'import_project', body);
  const again = await w.elm.peerFrom('tin', 'import_project', body);
  assert.deepEqual([again.status, again.body.offered, again.body.duplicate], [200, true, true]);
  assert.equal(w.elm.parts.move().offerItems().length, 1);
  const newer = importBody(w);
  await w.elm.peerFrom('tin', 'import_project', newer);
  assert.deepEqual(w.offers('elm').map((row) => row.move_id), [newer.moveId]);
  assert.deepEqual(w.elm.moves().map((row) => [row.move_id, row.state, row.code]), [[body.moveId, 'refused', MOVE.withdrawn]]);
  const old = await w.elm.peerFrom('tin', 'move_status', { moveId: body.moveId });
  assert.deepEqual([old.body.state, old.body.code], ['refused', MOVE.withdrawn]);
});

test('offers are capped by count and by bytes: past either the move is refused (too_many_offers) and its id fenced', async () => {
  const w = world({ offers: true });
  const body = importBody(w);
  const count = w.elm.mover({ offerLimits: { perRelay: 0, totalBytes: 1e9, checkTimeoutMs: 1000 } });
  await assert.rejects(count.handlers.import_project({ relayId: IDS.tin, body }), refusal(MOVE.refused, { reason: 'too_many_offers' }));
  assert.deepEqual(w.offers('elm'), []);
  assert.equal(w.elm.moves()[0].state, 'refused');
  const second = importBody(w);
  const bytes = w.elm.mover({ offerLimits: { perRelay: 10, totalBytes: moveBytes(second) - 1, checkTimeoutMs: 1000 } });
  await assert.rejects(bytes.handlers.import_project({ relayId: IDS.tin, body: second }), refusal(MOVE.refused, { reason: 'too_many_offers' }));
  assert.deepEqual(w.offers('elm'), []);
});

test('a move elm refuses for too many offers tells the person on tin that reason, not the bare code', async () => {
  const w = world({ offers: true });
  const insert = w.elm.db.prepare(`INSERT INTO project_move_offers (move_id, from_relay_id, project_id, project_key, project_name, export_json, bytes, created_at)
    VALUES (?, ?, ?, ?, 'Walnut', '{}', 2, '2026-12-01T09:00:00.000Z')`);
  for (let i = 0; i < 10; i += 1) insert.run(newMoveId(), IDS.tin, `prj_walnut${i}`, `walnut-${i}`);
  await assert.rejects(w.move(), (error) => {
    assert.equal(error.code, MOVE.refused);
    assert.deepEqual([error.details.reason, error.details.code, error.details.targetReason], ['target_refused', MOVE.refused, 'too_many_offers']);
    assert.match(error.message, /did not take the project \(it holds too many moves its person has not answered yet; try again later\)/);
    return true;
  });
  assertStayed(w);
});

test('move-check answers only the relay a move goes to, and a move that is over', async () => {
  const w = world({ offers: true });
  const moveId = await offered(w);
  const stranger = await w.tin.peerFrom('oak', 'move_check', { moveId, step: 'accept' });
  assert.deepEqual([stranger.status, stranger.body.state], [200, 'unknown']);
  assert.equal(w.tin.moves().find((row) => row.direction === 'out').lease_until, null);
  const bad = await w.tin.peerFrom('elm', 'move_check', { moveId, step: 'take' });
  assert.equal(bad.status, 400);
  await w.answer('elm', moveId, 'refuse');
  const over = await w.tin.peerFrom('elm', 'move_check', { moveId, step: 'accept' });
  assert.equal(over.body.state, 'cancelled');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createProjectParts } from './project-tool.mjs';
import { PROJECT_ERRORS as E, ProjectError } from './project-service.mjs';
import { BACKFILL_MAX } from './project-backfill.mjs';
import { BACKFILL_KIND } from './project-backfill-card.mjs';
import { PROJECT_ALREADY_DECIDED } from './project-owner-card.mjs';
import { pageHistory } from './project-page.mjs';

// An agent's backfill of shipped slices: filed for the owner's one Inbox
// card, counting nowhere until Confirm; Discard removes it; Confirm books
// the slices implemented by the proposing session, merged where the commit
// check (this relay's, batched at Confirm; a paired relay's, carried with
// its call) says so. Never verified.

const SELF = 'relay-a-instance';
const OTHER = 'relay-b-instance';
const REPO = { url: 'https://example.com/demo.git', branch: 'main' };
const CHECKED_AT = '2026-12-01T09:00:00.000Z';
const owner = { kind: 'person' };
const hex = (n) => n.toString(16).padStart(2, '0').repeat(20);
const agent = (conversationId, rights = ['slices']) => ({
  kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights,
  lineage: [{ relayId: SELF, conversationId }],
});
const peer = (conversationId) => ({
  kind: 'peer', relayId: OTHER, conversationId, relayName: 'relay B', rights: ['slices'],
  lineage: [{ relayId: OTHER, conversationId }],
});
const code = (expected) => (error) => error instanceof ProjectError && error.code === expected;

function setup({ repo = REPO, results = () => 'ok' } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const at = '2026-12-01T08:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, runtime_workspace_root_path) VALUES (?, ?, ?, ?, ?)`)
    .run('conv-a', 'Backfiller', at, at, '/home/dev/demo');
  const calls = [];
  const checker = {
    async checkCommit(input) {
      calls.push(input);
      const result = results(input.commit);
      return { result, ...(result === 'pending' ? { reason: 'ref_missing' } : {}), remote: 'origin', ref: `refs/remotes/origin/${input.repo.branch}`, checkedAt: CHECKED_AT };
    },
  };
  const parts = createProjectParts({ db, selfRelayId: SELF, checker, logger: { warn() {} } });
  const service = parts.service();
  service.createProject(owner, { key: 'alpha', name: 'Alpha', ...(repo ? { repo } : {}) });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'One' });
  service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Two' });
  service.addSlice(owner, 'alpha', { milestone: 'm2', key: 'next', title: 'Next up', state: 'ready' });
  const card = parts.backfillCard({ sessionOf: (id) => ({ id, title: `Session ${id}`, startedBy: 'agent', group: null }) });
  const projectId = service.readProject('alpha', { historyLimit: 0 }).project.id;
  const slices = () => db.prepare('SELECT key, state, merged_json, implemented_json, implementers_json FROM project_slices ORDER BY key').all()
    .map((row) => ({ key: row.key, state: row.state, merged: JSON.parse(row.merged_json ?? 'null'), implemented: JSON.parse(row.implemented_json ?? 'null'), implementers: JSON.parse(row.implementers_json ?? '[]') }));
  const history = (prefix) => db.prepare('SELECT action, after_json FROM project_history WHERE action LIKE ? ORDER BY seq').all(`${prefix}%`)
    .map((row) => ({ action: row.action, after: JSON.parse(row.after_json ?? 'null') }));
  return { db, parts, service, card, projectId, slices, history, calls };
}

const item = (key, extra = {}) => ({ milestone: 'm1', key, title: `Slice ${key}`, state: 'merged', commit: hex(key.length + 16), branch: `feat/${key}`, note: `shipped ${key}`, ...extra });

test('a backfill is pending and counts nowhere: no slices, progress, next_slice or release group until the owner confirms', () => {
  const { service, card, slices, history } = setup();
  const before = service.readProject('alpha', { historyLimit: 0 });
  const out = service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('a1'), item('a2', { state: 'implemented' })] });
  assert.equal(out.status, 'pending');
  assert.match(out.backfillId, /^bfl_/);
  assert.deepEqual([out.added, out.count, out.version], [2, 2, 1]);
  const after = service.readProject('alpha', { historyLimit: 0 });
  assert.deepEqual(after.progress, before.progress);
  assert.deepEqual(after.milestones.map((m) => m.slices.map((s) => s.key)), [[], ['next']]);
  assert.deepEqual(after.releaseGroups, before.releaseGroups);
  assert.equal(service.nextSlice('alpha').slice.key, 'next');
  assert.deepEqual(slices().map((row) => row.key), ['next']);
  assert.deepEqual(history('backfill.'), [{ action: 'backfill.propose', after: { backfillId: out.backfillId, added: 2, count: 2 } }]);
  const [shown] = card.items();
  assert.equal(shown.kind, BACKFILL_KIND);
  assert.equal(shown.question, 'Book 2 shipped slices in Alpha?');
  assert.deepEqual(shown.slices.map((s) => [s.milestone, s.key, s.state, s.commit, s.branch, s.note]), [
    ['m1', 'a1', 'merged', hex(18), 'feat/a1', 'shipped a1'],
    ['m1', 'a2', 'implemented', hex(18), 'feat/a2', 'shipped a2'],
  ]);
  assert.equal(shown.proposedByText, 'Session conv-a');
  assert.deepEqual(card.items({ forRemote: true }), [], 'not in a paired relay\'s view of this Inbox');
});

test('Confirm runs this relay\'s checks once, batched, and books the slices implemented by the proposer, merged with checked commits', async () => {
  const { db, service, card, projectId, slices, history, calls } = setup({ results: (commit) => (commit === hex(19) ? 'missing' : 'ok') });
  const { backfillId } = service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('b1'), item('b22'), item('b333', { state: 'implemented' }), item('b4444', { state: 'merged' })] });
  // b22: hex(19) → missing; b4444: hex(21) → ok.
  const out = await card.answer({ projectId, backfillId, decision: 'confirm', version: 1 });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(calls.length, 3, 'one check per merged slice, none for implemented');
  assert.ok(calls.every((call) => call.cwd === '/home/dev/demo'), 'in the proposer\'s checkout');
  const rows = Object.fromEntries(slices().map((row) => [row.key, row]));
  for (const key of ['b1', 'b22', 'b333', 'b4444']) {
    assert.equal(rows[key].state, 'implemented', key);
    assert.deepEqual([rows[key].implemented.relayId, rows[key].implemented.conversationId, rows[key].implemented.backfill], [SELF, 'conv-a', backfillId]);
    assert.deepEqual(rows[key].implementers, [{ relayId: SELF, conversationId: 'conv-a' }], 'the proposer may not verify it');
  }
  assert.equal(rows.b1.merged.check.result, 'ok');
  assert.equal(rows.b1.merged.commit, hex(18));
  assert.equal(rows.b4444.merged.check.result, 'ok');
  assert.equal(rows.b22.merged, null, 'a missing commit gets no merged mark');
  assert.equal(rows.b333.merged, null);
  const confirm = history('backfill.confirm');
  assert.deepEqual(confirm, [{ action: 'backfill.confirm', after: { backfillId, count: 4, merged: 2, checks: { ok: 2, missing: 1 } } }]);
  assert.deepEqual(card.items(), []);
  const again = await card.answer({ projectId, backfillId, decision: 'discard', version: 1 });
  assert.deepEqual([again.status, again.body.code], [409, PROJECT_ALREADY_DECIDED]);
  // The page's history rows keep the counts and name the backfill on each booked slice.
  const page = pageHistory(service, projectId, SELF).entries;
  const row = (action) => page.filter((entry) => entry.action === action).map((entry) => entry.after);
  assert.deepEqual(row('backfill.propose'), [{ backfillId: true, added: 4, count: 4 }]);
  assert.deepEqual(row('backfill.confirm'), [{ backfillId: true, count: 4, merged: 2, checks: true }]);
  assert.ok(row('slice.state').every((after) => after.backfill === true && after.state === 'implemented'));
  assert.equal(row('slice.state').filter((after) => after.merged === true).length, 2);
  // Each slice was added by the proposing agent, confirmed by the owner.
  const added = page.filter((entry) => entry.action === 'slice.add' && entry.after?.backfill);
  assert.equal(page.find((entry) => entry.action === 'slice.add' && !entry.after?.backfill).who, 'owner', 'the owner\'s own slice stays the owner\'s');
  assert.equal(added.length, 4);
  assert.ok(added.every((entry) => entry.who === 'home_agent' && entry.after.backfill === true && entry.after.confirmedBy === true), JSON.stringify(added));
  const stored = db.prepare(`SELECT actor_json, after_json FROM project_history WHERE action = 'slice.add' AND json_extract(after_json, '$.backfill') = ?`).all(backfillId)
    .map((r) => [JSON.parse(r.actor_json), JSON.parse(r.after_json)]);
  assert.equal(stored.length, 4);
  for (const [actor, after] of stored) {
    assert.deepEqual([actor.kind, actor.relayId, actor.conversationId, after.confirmedBy], ['agent', SELF, 'conv-a', 'owner']);
  }
  // The Confirm itself and the bookings stay the owner's.
  assert.equal(db.prepare(`SELECT json_extract(actor_json, '$.kind') AS kind FROM project_history WHERE action = 'backfill.confirm'`).get().kind, 'person');
  assert.ok(page.filter((entry) => entry.action === 'slice.state').every((entry) => entry.who === 'owner'));
  // The answer names what each slice was filed as, so the toast can tell an unchecked merged slice from an implemented one.
  assert.deepEqual(out.body.slices.map((s) => [s.key, s.filed, s.merged, s.check ?? null]), [['b1', 'merged', true, 'ok'], ['b22', 'merged', false, 'missing'], ['b333', 'implemented', false, null], ['b4444', 'merged', true, 'ok']]);
});

test('Discard removes the pending backfill completely; nothing is booked', async () => {
  const { db, service, card, projectId, slices, history, calls } = setup();
  const { backfillId } = service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('d1')] });
  const out = await card.answer({ projectId, backfillId, decision: 'discard', version: 1 });
  assert.equal(out.status, 200);
  assert.equal(calls.length, 0, 'no check for a discard');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_backfills').get().n, 0);
  assert.deepEqual(slices().map((row) => row.key), ['next']);
  assert.deepEqual(history('backfill.').map((row) => row.action), ['backfill.propose', 'backfill.discard']);
  // The key is free again for a new backfill.
  assert.equal(service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('d1')] }).status, 'pending');
});

test('a backfill never sets verified; a short, padded or missing commit and a merged slice without a repo are refused', () => {
  const { service } = setup();
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('v1', { state: 'verified' })] }), (error) => code(E.invalid)(error) && /never sets verified/.test(error.message));
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('v2', { commit: 'abc1234' })] }), code(E.invalid));
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('v3', { commit: `${'a'.repeat(28)}${'0'.repeat(12)}` })] }), code(E.invalid));
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('v4', { commit: '' })] }), code(E.evidenceRequired));
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('v5', { state: 'planned' })] }), code(E.invalid));
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('next')] }), code(E.keyTaken));
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('v6'), item('V6')] }), code(E.keyTaken));
  assert.throws(() => service.proposeBackfill(agent('conv-a', []), 'alpha', { slices: [item('v7')] }), code(E.rightRequired));
  assert.throws(() => service.proposeBackfill(owner, 'alpha', { slices: [item('v8')] }), code(E.invalid), 'the owner books on the page');
  const bare = setup({ repo: null });
  assert.throws(() => bare.service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('v9')] }), code(E.evidenceRequired));
  assert.equal(bare.service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('v9', { state: 'implemented' })] }).status, 'pending');
  assert.equal(service.pendingBackfill(service.readProject('alpha', { historyLimit: 0 }).project.id), null, 'nothing was filed');
});

test(`a pending backfill holds at most ${BACKFILL_MAX} slices; the same session adds to it, another session is refused while it waits`, () => {
  const { service, card } = setup();
  const many = (from, n) => Array.from({ length: n }, (_, i) => item(`k${from + i}`, { commit: hex(from + i + 1) }));
  const first = service.proposeBackfill(agent('conv-a'), 'alpha', { slices: many(0, 30) });
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('k3')] }), code(E.keyTaken), 'a key already waiting');
  const second = service.proposeBackfill(agent('conv-a'), 'alpha', { slices: many(30, 20) });
  assert.equal(second.backfillId, first.backfillId, 'one card');
  assert.deepEqual([second.count, second.version], [50, 2]);
  assert.throws(() => service.proposeBackfill(agent('conv-a'), 'alpha', { slices: many(50, 1) }), (error) => code(E.invalid)(error) && error.details.max === BACKFILL_MAX);
  assert.throws(() => service.proposeBackfill(agent('conv-b'), 'alpha', { slices: many(60, 1) }), code(E.proposalsFull));
  assert.equal(card.items().length, 1);
  assert.equal(card.items()[0].slices.length, 50);
});

test('a card drawn before the backfill grew is a conflict; only a person answers it', async () => {
  const { service, card, projectId, slices } = setup();
  const { backfillId } = service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('g1')] });
  service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('g2')] });
  const stale = await card.answer({ projectId, backfillId, decision: 'confirm', version: 1 });
  assert.deepEqual([stale.status, stale.body.code], [409, E.conflict]);
  // The version is required: an answer without the one the card was drawn
  // with is refused, never taken as the newest (Confirm and Discard alike).
  for (const decision of ['confirm', 'discard']) {
    for (const version of [undefined, null, '', '2', 2.5, 0, -1, true, [2], { n: 2 }]) {
      const out = await card.answer({ projectId, backfillId, decision, version });
      assert.deepEqual([out.status, out.body.code, out.body.details?.field], [400, E.invalid, 'version'], `${decision} with ${JSON.stringify(version)}`);
      assert.throws(() => service.decideBackfill(owner, 'alpha', backfillId, { decision, version }), code(E.invalid), `service: ${decision} with ${JSON.stringify(version)}`);
    }
  }
  assert.equal(card.items().length, 1, 'still waiting');
  for (const actor of [agent('conv-a'), agent('conv-b'), peer('conv-far')]) {
    for (const decision of ['confirm', 'discard']) {
      assert.throws(() => service.decideBackfill(actor, 'alpha', backfillId, { decision }), code(E.ownerOnly), `${actor.kind} ${decision}`);
    }
  }
  assert.deepEqual(slices().map((row) => row.key), ['next']);
  assert.equal((await card.answer({ projectId, backfillId, decision: 'confirm', version: 2 })).status, 200);
  assert.deepEqual(slices().map((row) => row.key), ['g1', 'g2', 'next']);
});

test('a paired relay\'s backfill lands with the checks its own relay ran at the call; a pending check marks nothing checked', async () => {
  const { service, card, projectId, slices, calls } = setup();
  const carried = (commit, result) => ({ result, ...(result === 'pending' ? { reason: 'no_checkout' } : {}), commit, checkedAt: CHECKED_AT, relayId: OTHER, ref: 'refs/remotes/origin/main' });
  const forged = (commit) => ({ ...carried(commit, 'ok'), relayId: SELF });
  const input = { slices: [item('p1', { commit: hex(1) }), item('p2', { commit: hex(2) }), item('p3', { commit: hex(3) })] };
  const { backfillId } = service.proposeBackfill(peer('conv-far'), 'alpha', input, { backfillChecks: [carried(hex(1), 'ok'), carried(hex(2), 'pending'), forged(hex(3))] });
  const out = await card.answer({ projectId, backfillId, decision: 'confirm', version: 1 });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(calls.length, 0, 'the home runs no check of a paired proposer\'s commit');
  const rows = Object.fromEntries(slices().map((row) => [row.key, row]));
  assert.deepEqual([rows.p1.merged.check.result, rows.p1.merged.check.relayId], ['ok', OTHER]);
  assert.deepEqual([rows.p2.merged.check.result, rows.p2.merged.check.reason], ['pending', 'no_checkout'], 'stored as pending, as a paired mark is');
  assert.equal(rows.p3.merged, null, 'a check not of the proposer\'s relay is no check');
  assert.deepEqual(rows.p1.implementers, [{ relayId: OTHER, conversationId: 'conv-far' }]);
  // Added by the paired relay's agent, as the page shows it.
  const added = pageHistory(service, projectId, SELF).entries.filter((entry) => entry.action === 'slice.add' && entry.after?.backfill);
  assert.deepEqual(added.map((entry) => [entry.who, entry.after.backfill, entry.after.confirmedBy]), [['paired_agent', true, true], ['paired_agent', true, true], ['paired_agent', true, true]]);
  assert.ok(Object.values(rows).every((row) => row.state !== 'verified'));
});

test('a deleted project takes its pending backfill with it', () => {
  const { db, service } = setup();
  service.proposeBackfill(agent('conv-a'), 'alpha', { slices: [item('x1')] });
  service.deleteProject(owner, 'alpha', { confirm: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_backfills').get().n, 0);
});

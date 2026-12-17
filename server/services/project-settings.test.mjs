import test from 'node:test';
import assert from 'node:assert/strict';

import { PROJECT_ERRORS as E, ProjectError } from './project-service.mjs';
import { MOVE_TO_OLDER_TARGET, PROJECTS_WITH_OFFERS, PROJECT_MOVE_ERRORS as MOVE } from './project-move.mjs';
import {
  MOVE_ACCEPTED_TEXT,
  MOVE_AWAITING_TEXT,
  MOVE_LEASED_TEXT,
  MOVE_TARGET_NOTES,
  MOVE_TARGET_REASONS,
  MOVE_TOO_OLD_TEXT,
  MOVE_UNPAIRED_TEXT,
  MOVE_UNRESOLVED_TEXT,
  PROJECT_SETTINGS_FIELDS,
  createMoveTargets,
  isUnresolvedMove,
  resolvedMove,
  settingsChanges,
  unresolvedMoveText,
} from './project-settings.mjs';

// A paired relay's key for this relay, in the shape the registry keeps it (an invented value).
const KEYED = Object.freeze({ peerToken: `oarp1_${'k'.repeat(32)}`, peerTokenState: 'active', protocol: 2 });

const invalid = (field) => (error) => {
  assert.ok(error instanceof ProjectError);
  assert.equal(error.code, E.invalid);
  if (field) assert.equal(error.details.field, field);
  return true;
};

test('settingsChanges: the version apart, the fields the settings save, the standing rules among them; other fields are refused', () => {
  assert.deepEqual(settingsChanges({ version: 4, name: 'Quince', archived: false }), { changes: { name: 'Quince', archived: false }, version: 4 });
  assert.deepEqual(settingsChanges({ version: 0 }), { changes: {}, version: 0 });
  assert.ok(PROJECT_SETTINGS_FIELDS.includes('rules'));
  assert.deepEqual(settingsChanges({ version: 2, rules: 'Run the tests first.' }), { changes: { rules: 'Run the tests first.' }, version: 2 });
  assert.deepEqual(settingsChanges({ version: 2, rules: '' }), { changes: { rules: '' }, version: 2 });
  for (const rules of [null, 4, ['x'], { text: 'x' }]) assert.throws(() => settingsChanges({ version: 1, rules }), invalid('rules'));
  for (const body of [null, 'x', [], undefined]) assert.throws(() => settingsChanges(body), invalid());
  for (const version of [undefined, null, '4', 4.5, Number.NaN]) assert.throws(() => settingsChanges({ version, name: 'x' }), invalid('version'));
  assert.throws(() => settingsChanges({ version: 1, rules: 'x', moving: true }), (error) => {
    assert.deepEqual(error.details.fields, ['moving']);
    return true;
  });
  assert.throws(() => settingsChanges({ version: 1, archived: 'true' }), invalid('archived'));
});

test('resolvedMove: only a target_refused refusal reads as cancelled; isUnresolvedMove only for PROJECT_MOVE_UNRESOLVED', () => {
  const refused = new ProjectError(MOVE.refused, 'not taken', { reason: 'target_refused', projectId: 'p1', toRelayId: 'r1', code: 'X_CODE' });
  assert.deepEqual(resolvedMove(refused), { ok: true, state: 'cancelled', projectId: 'p1', toRelayId: 'r1', code: 'X_CODE' });
  assert.equal(resolvedMove(new ProjectError(MOVE.refused, 'no', { reason: 'not_moving' })), null);
  assert.equal(resolvedMove(Object.assign(new Error('x'), { code: MOVE.refused, details: { reason: 'target_refused' } })), null);
  assert.equal(isUnresolvedMove(new ProjectError(MOVE.unresolved, 'waits', {})), true);
  assert.equal(isUnresolvedMove(refused), false);
  assert.equal(isUnresolvedMove(Object.assign(new Error('x'), { code: MOVE.unresolved })), false);
});

test('createMoveTargets: no client or a registry that throws lists none; a relay without an answer of its own does not hold up the others', async () => {
  assert.deepEqual(await createMoveTargets({ registry: { list: () => [{ relayId: 'r1' }] } }).targets(), { targets: [] });
  assert.deepEqual(await createMoveTargets({ registry: { list: () => { throw new Error('x'); } }, client: { request: async () => ({}) } }).targets(), { targets: [] });
  const order = [];
  const targets = createMoveTargets({
    registry: { list: async () => [{ id: 'a', relayId: 'ra', name: 'a-test', ...KEYED }, { id: 'b', relayId: 'rb', name: 'b-test', ...KEYED }] },
    client: {
      async request(entry) {
        if (entry.id === 'a') await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(entry.id);
        if (entry.id === 'a') throw new Error('socket hang up');
        return { remoteRelays: { projects: PROJECTS_WITH_OFFERS } };
      },
    },
    concurrency: 2,
  });
  const { targets: rows } = await targets.targets();
  assert.deepEqual(order, ['b', 'a']);
  assert.deepEqual(rows.map((row) => [row.relayId, row.offered, row.reason || null]), [['ra', false, MOVE_TARGET_REASONS.noAnswer], ['rb', true, null]]);
});

test('createMoveTargets: a relay this relay holds no usable key from is not offered and not asked: no key yet, or a protocol before keys', async () => {
  const asked = [];
  const targets = createMoveTargets({
    registry: {
      list: () => [
        { id: 'k', relayId: 'rk', name: 'keyed-test', ...KEYED },
        { id: 'n', relayId: 'rn', name: 'nokey-test', protocol: 2, tokenMode: 'custom', token: 'stored-token-not-a-key' },
        { id: 'o', relayId: 'ro', name: 'old-test', ...KEYED, protocol: 1 },
        { id: 'r', relayId: 'rr', name: 'required-test', protocol: 2, peerTokenState: 'required' },
      ],
    },
    client: { async request(entry) { asked.push(entry.id); return { remoteRelays: { projects: PROJECTS_WITH_OFFERS } }; } },
  });
  const { targets: rows } = await targets.targets();
  assert.deepEqual(rows.map((row) => [row.relayId, row.offered, row.reason || null]), [
    ['rk', true, null],
    ['rn', false, MOVE_TARGET_REASONS.noKeyYet],
    ['ro', false, MOVE_TARGET_REASONS.tooOld],
    ['rr', false, MOVE_TARGET_REASONS.noKeyYet],
  ]);
  assert.deepEqual(asked, ['k']);
});

// A relay with the Accept card, and an older one without it.
const newAndOld = (options = {}) => createMoveTargets({
  registry: { list: () => [{ id: 'n', relayId: 'rn', name: 'new-test', ...KEYED }, { id: 'o', relayId: 'ro', name: 'old-test', ...KEYED }] },
  client: { async request(entry) { return { remoteRelays: { projects: entry.id === 'n' ? PROJECTS_WITH_OFFERS : PROJECTS_WITH_OFFERS - 1 } }; } },
  ...options,
});
const pickerRows = async (targets) => (await targets.targets()).targets.map((row) => [row.relayId, row.offered, row.note || row.reason || null]);

test('createMoveTargets: a relay with the Accept card is offered plainly; an older one takes the project at once and the picker says so, or is not offered', async () => {
  assert.deepEqual(await pickerRows(newAndOld({ olderTarget: 'at_once' })), [['rn', true, null], ['ro', true, MOVE_TARGET_NOTES.atOnce]]);
  assert.deepEqual(await pickerRows(newAndOld({ olderTarget: 'refuse' })), [['rn', true, null], ['ro', false, MOVE_TARGET_REASONS.noCard]]);
});

test('an older target takes the project at once unless MOVE_TO_OLDER_TARGET says otherwise', async () => {
  assert.equal(MOVE_TO_OLDER_TARGET, 'at_once');
  assert.deepEqual(await pickerRows(newAndOld()), [['rn', true, null], ['ro', true, MOVE_TARGET_NOTES.atOnce]]);
});

test('the words for a move that still waits, by why; a refusal by the other relay\'s owner keeps its reason', () => {
  const unresolved = (details) => new ProjectError(MOVE.unresolved, 'x', details);
  assert.equal(unresolvedMoveText(unresolved({ case: 'owner' })), MOVE_AWAITING_TEXT);
  assert.equal(unresolvedMoveText(unresolved({ case: 'unpaired', leaseUntil: '2026-12-01T10:05:00.000Z' })), MOVE_LEASED_TEXT);
  assert.equal(unresolvedMoveText(unresolved({ case: 'unpaired', leased: true })), MOVE_ACCEPTED_TEXT);
  assert.equal(unresolvedMoveText(unresolved({ case: 'too_old', leased: true })), MOVE_ACCEPTED_TEXT);
  assert.equal(unresolvedMoveText(unresolved({ case: 'unpaired' })), MOVE_UNPAIRED_TEXT);
  assert.equal(unresolvedMoveText(unresolved({ case: 'too_old' })), MOVE_TOO_OLD_TEXT);
  assert.equal(unresolvedMoveText(unresolved({ case: 'no_answer' })), MOVE_UNRESOLVED_TEXT);
  assert.equal(unresolvedMoveText(unresolved({})), MOVE_UNRESOLVED_TEXT);
  // Each says what ends the wait; none offers to cancel here.
  for (const words of [MOVE_ACCEPTED_TEXT, MOVE_UNPAIRED_TEXT, MOVE_TOO_OLD_TEXT, MOVE_UNRESOLVED_TEXT]) assert.match(words, /stays moving until /);
  const refused = new ProjectError(MOVE.refused, 'x', { reason: 'target_refused', projectId: 'p', toRelayId: 'r', code: MOVE.refused, by: 'owner', note: 'Not here' });
  assert.deepEqual(resolvedMove(refused), { ok: true, state: 'cancelled', projectId: 'p', toRelayId: 'r', code: MOVE.refused, by: 'owner', note: 'Not here' });
});

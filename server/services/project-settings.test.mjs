import test from 'node:test';
import assert from 'node:assert/strict';

import { PROJECT_ERRORS as E, ProjectError } from './project-service.mjs';
import { PROJECT_MOVE_ERRORS as MOVE } from './project-move.mjs';
import {
  MOVE_TARGET_REASONS,
  PROJECT_SETTINGS_FIELDS,
  createMoveTargets,
  isUnresolvedMove,
  resolvedMove,
  settingsChanges,
} from './project-settings.mjs';

// A paired relay's key for this relay, in the shape the registry keeps it (an invented value).
const KEYED = Object.freeze({ peerToken: `oarp1_${'k'.repeat(32)}`, peerTokenState: 'active', protocol: 2 });

const invalid = (field) => (error) => {
  assert.ok(error instanceof ProjectError);
  assert.equal(error.code, E.invalid);
  if (field) assert.equal(error.details.field, field);
  return true;
};

test('settingsChanges: the version apart, the fields the settings save; standing rules and other fields are refused', () => {
  assert.deepEqual(settingsChanges({ version: 4, name: 'Quince', archived: false }), { changes: { name: 'Quince', archived: false }, version: 4 });
  assert.deepEqual(settingsChanges({ version: 0 }), { changes: {}, version: 0 });
  assert.ok(!PROJECT_SETTINGS_FIELDS.includes('rules'));
  for (const body of [null, 'x', [], undefined]) assert.throws(() => settingsChanges(body), invalid());
  for (const version of [undefined, null, '4', 4.5, Number.NaN]) assert.throws(() => settingsChanges({ version, name: 'x' }), invalid('version'));
  assert.throws(() => settingsChanges({ version: 1, rules: 'x', moving: true }), (error) => {
    assert.deepEqual(error.details.fields, ['rules', 'moving']);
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
        return { remoteRelays: { projects: 1 } };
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
    client: { async request(entry) { asked.push(entry.id); return { remoteRelays: { projects: 1 } }; } },
  });
  const { targets: rows } = await targets.targets();
  assert.deepEqual(rows.map((row) => [row.relayId, row.offered, row.reason || null]), [
    ['rk', true, null],
    ['rn', false, MOVE_TARGET_REASONS.noKey],
    ['ro', false, MOVE_TARGET_REASONS.noKey],
    ['rr', false, MOVE_TARGET_REASONS.noKey],
  ]);
  assert.deepEqual(asked, ['k']);
});

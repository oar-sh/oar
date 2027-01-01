import test from 'node:test';
import assert from 'node:assert/strict';

import { releaseGroupVersion, releaseGroupsInOrder } from './project-release-display-order.mjs';

// The page's order of a project's release groups for each Release groups
// choice, over a stored order that is mixed.

const group = (key, extra = {}) => ({ id: `rel_${key}`, key, ...extra });
// Stored (Manual) order: .45 .52 .51 .53, with one key that is no version between them.
const STORED = [group('0.9.45'), group('0.9.52'), group('backlog'), group('0.9.51'), group('0.9.53')];
const keys = (groups) => groups.map((each) => each.key);

test('Manual keeps the stored order; anything else that is no choice too', () => {
  assert.deepEqual(keys(releaseGroupsInOrder(STORED, 'manual')), ['0.9.45', '0.9.52', 'backlog', '0.9.51', '0.9.53']);
  assert.deepEqual(keys(releaseGroupsInOrder(STORED, 'sideways')), keys(STORED));
  assert.notEqual(releaseGroupsInOrder(STORED, 'manual'), STORED, 'a new array');
  assert.deepEqual(releaseGroupsInOrder(null, 'newest'), []);
});

test('Newest first and Oldest first sort by version; a key that is no version keeps its place after them', () => {
  assert.deepEqual(keys(releaseGroupsInOrder(STORED, 'newest')), ['0.9.53', '0.9.52', '0.9.51', '0.9.45', 'backlog']);
  assert.deepEqual(keys(releaseGroupsInOrder(STORED, 'oldest')), ['0.9.45', '0.9.51', '0.9.52', '0.9.53', 'backlog']);
  const two = [group('later'), group('1.0.0'), group('someday')];
  assert.deepEqual(keys(releaseGroupsInOrder(two, 'newest')), ['1.0.0', 'later', 'someday'], 'non-versions in their stored order');
  assert.deepEqual(keys(releaseGroupsInOrder(two, 'oldest')), ['1.0.0', 'later', 'someday']);
});

test('release candidates sort below their release and by number; a v prefix reads; a released group goes by its release version', () => {
  const rc = [group('0.9.53'), group('0.9.53-RC10'), group('v0.9.52'), group('0.9.53-RC2')];
  assert.deepEqual(keys(releaseGroupsInOrder(rc, 'newest')), ['0.9.53', '0.9.53-RC10', '0.9.53-RC2', 'v0.9.52']);
  const shipped = group('spring', { release: { releaseVersion: '2.1.0' } });
  assert.equal(releaseGroupVersion(shipped).minor, 1);
  assert.equal(releaseGroupVersion(group('spring')), null);
  assert.deepEqual(keys(releaseGroupsInOrder([group('2.0.0'), shipped, group('2.2.0')], 'oldest')), ['2.0.0', 'spring', '2.2.0']);
});

test('equal versions keep their stored order', () => {
  const same = [group('1.0.0', { id: 'a' }), group('v1.0.0', { id: 'b' })];
  assert.deepEqual(releaseGroupsInOrder(same, 'newest').map((each) => each.id), ['a', 'b']);
  assert.deepEqual(releaseGroupsInOrder(same, 'oldest').map((each) => each.id), ['a', 'b']);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { channelForVersion, compareSemverIsh, manifestEntryFor, parseSemverIsh, versionFitsChannel } from './update-semver.mjs';

test('release versions order by triple', () => {
  assert.equal(compareSemverIsh('0.9.1', '0.9.0'), 1);
  assert.equal(compareSemverIsh('0.9.1', '0.10.0'), -1);
  assert.equal(compareSemverIsh('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemverIsh('0.9.1', '0.9.1'), 0);
  assert.equal(compareSemverIsh('v0.9.2', '0.9.1'), 1, 'a leading v is tolerated');
});

test('prereleases sort below the release with the same triple', () => {
  assert.equal(compareSemverIsh('0.9.1-beta.2', '0.9.1'), -1);
  assert.equal(compareSemverIsh('0.9.1', '0.9.1-beta.2'), 1);
  assert.equal(compareSemverIsh('0.9.1-beta.2', '0.9.1-beta.1'), 1);
  assert.equal(compareSemverIsh('0.9.1-beta.2', '0.9.0'), 1);
  assert.equal(compareSemverIsh('0.9.1-beta.1', '0.9.1-beta.1'), 0);
});

test('garbage parses to null and compares as equal (no update)', () => {
  assert.equal(parseSemverIsh('not-a-version'), null);
  assert.equal(parseSemverIsh(''), null);
  assert.equal(parseSemverIsh(null), null);
  assert.equal(compareSemverIsh('garbage', '0.9.1'), 0);
  assert.equal(compareSemverIsh('0.9.1', undefined), 0);
});

test('channel follows the installed version', () => {
  assert.equal(channelForVersion('0.9.1'), 'stable');
  assert.equal(channelForVersion('0.9.1-beta.1'), 'beta');
  assert.equal(channelForVersion('0.9.1-beta'), 'beta');
  assert.equal(channelForVersion('junk'), 'stable');
});

test('a release candidate (rc.N, rcN, RCN) is never on the stable channel', () => {
  for (const version of ['0.9.53-RC1', '0.9.53-rc1', '0.9.53-rc.1', '0.9.53-RC.2', '0.9.53-rc']) {
    assert.equal(channelForVersion(version), 'rc', version);
    assert.equal(versionFitsChannel(version, 'stable'), false, version);
    assert.equal(versionFitsChannel(version, 'rc'), true, version);
  }
  assert.equal(versionFitsChannel('0.9.53', 'stable'), true);
  assert.equal(versionFitsChannel('0.9.53-beta.1', 'stable'), false);
  assert.equal(versionFitsChannel('junk', 'stable'), false);
});

test('a stable relay is offered the stable entry only when it is a release', () => {
  const manifest = (stable, extra = {}) => ({ schemaVersion: 1, channels: { stable: { version: stable }, ...extra } });
  assert.equal(manifestEntryFor(manifest('0.9.53'), 'stable')?.version, '0.9.53');
  assert.equal(manifestEntryFor(manifest('0.9.53-RC1'), 'stable'), null);
  assert.equal(manifestEntryFor(manifest('0.9.53-rc.1'), 'stable'), null);
  assert.equal(manifestEntryFor(manifest('0.9.52', { rc: { version: '0.9.53-rc.2' } }), 'rc')?.version, '0.9.53-rc.2');
  assert.equal(manifestEntryFor(manifest('0.9.53'), 'rc')?.version, '0.9.53', 'without an rc entry: the stable one');
  assert.equal(manifestEntryFor(manifest('garbage'), 'stable'), null);
  assert.equal(manifestEntryFor(null, 'stable'), null);
});

test('numeric release-candidate ids compare as numbers', () => {
  assert.equal(compareSemverIsh('0.9.53-RC10', '0.9.53-RC2'), 1);
  assert.equal(compareSemverIsh('0.9.53-RC2', '0.9.53-RC10'), -1);
  assert.equal(compareSemverIsh('0.9.53-rc10', '0.9.53-rc9'), 1);
  assert.equal(compareSemverIsh('0.9.53-rc.10', '0.9.53-rc.2'), 1);
  assert.equal(compareSemverIsh('0.9.53-RC1', '0.9.53-RC1'), 0);
  assert.equal(compareSemverIsh('0.9.53-RC1', '0.9.53'), -1, 'below the release');
  assert.equal(compareSemverIsh('0.9.53-RC1', '0.9.52'), 1, 'above the release before');
});

test('the two release-candidate forms (RCn, rc.N) compare by their number, not by their spelling', () => {
  assert.equal(compareSemverIsh('0.9.53-RC3', '0.9.53-rc.2'), 1);
  assert.equal(compareSemverIsh('0.9.53-rc.2', '0.9.53-RC3'), -1);
  assert.equal(compareSemverIsh('0.9.53-RC10', '0.9.53-rc.9'), 1);
  // On purpose: the update check (update-install-service sameVersion) reads these as one version.
  assert.equal(compareSemverIsh('0.9.53-RC2', '0.9.53-rc.2'), 0);
  assert.equal(compareSemverIsh('0.9.53-RC.2', '0.9.53-rc2'), 0);
  assert.equal(compareSemverIsh('0.9.53-RC1', '0.9.53-beta.4'), 1, 'a candidate above a beta, in either spelling');
  assert.equal(compareSemverIsh('0.9.53-rc', '0.9.53-RC1'), -1);
  assert.equal(compareSemverIsh('0.9.53-rc.9', '0.9.53'), -1, 'below the release');
});

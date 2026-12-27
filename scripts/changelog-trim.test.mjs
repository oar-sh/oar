import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CHANGELOG, CHANGELOG_KEEP_RELEASES, changelogSections, fullChangelogUrl, linkLine,
  shippedChangelogProblems, trimChangelog,
} from './changelog-trim.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const source = fs.readFileSync(path.join(repoRoot, CHANGELOG), 'utf8');

const demoManifest = { version: '2.3.0', repository: { type: 'git', url: 'git+https://github.com/example-org/demo.git' } };
const release = (version, body = `- Change of ${version}.`) => `## [${version}] — 2026-01-01\n\n${body}\n`;
const demoChangelog = (versions, { unreleased = true } = {}) => [
  '# Changelog\n\nAll notable changes.\n',
  ...(unreleased ? ['## [Unreleased]\n\n- Coming next.\n'] : []),
  ...versions.map((version) => release(version, `### Added\n\n- One of ${version}.\n\n### Fixed\n\n- Two of ${version}.`)),
].join('\n');

test('the link line names the public repository from package.json', () => {
  assert.equal(fullChangelogUrl(manifest), 'https://github.com/oar-sh/oar/blob/main/CHANGELOG.md');
  assert.equal(fullChangelogUrl(demoManifest), 'https://github.com/example-org/demo/blob/main/CHANGELOG.md');
  assert.throws(() => fullChangelogUrl({}), /no GitHub repository/);
});

test('the shipped changelog of this checkout: [Unreleased] if any, the package version, the link line, the newest releases whole', () => {
  const shipped = trimChangelog(source, manifest);
  assert.deepEqual(shippedChangelogProblems(shipped, source, manifest), []);
  const { preamble, sections } = changelogSections(shipped);
  assert.ok(preamble.includes(linkLine(manifest)));
  const versions = sections.map((section) => section.version);
  const released = versions.filter((version) => version !== 'Unreleased');
  assert.equal(released[0], manifest.version);
  assert.deepEqual(versions.slice(0, versions.indexOf(manifest.version)), versions[0] === 'Unreleased' ? ['Unreleased'] : []);
  assert.equal(released.length, Math.min(CHANGELOG_KEEP_RELEASES, changelogSections(source).sections.filter((s) => s.version !== 'Unreleased').length));
  assert.ok(shipped.length < source.length / 2, `the cut copy (${shipped.length} bytes) is far smaller than the full one (${source.length})`);
});

test('the full file fails the pin (too many releases)', () => {
  const problems = shippedChangelogProblems(source, source, manifest);
  assert.ok(problems.some((p) => /more than 10/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /no link line/.test(p)), problems.join('\n'));
});

test('a cut inside an entry, a missing link line, a wrong first version or an extra heading fails the pin', () => {
  const full = demoChangelog(['2.3.0', '2.2.0', '2.1.0']);
  const good = trimChangelog(full, demoManifest, 2);
  assert.deepEqual(shippedChangelogProblems(good, full, demoManifest, 2), []);
  assert.deepEqual(changelogSections(good).sections.map((s) => s.version), ['Unreleased', '2.3.0', '2.2.0']);

  const midEntry = good.slice(0, good.indexOf('### Fixed', good.indexOf('## [2.2.0]')));
  assert.ok(shippedChangelogProblems(midEntry, full, demoManifest, 2).some((p) => /\[2\.2\.0\] is not whole/.test(p)));
  assert.ok(shippedChangelogProblems(good.replace(linkLine(demoManifest), ''), full, demoManifest, 2).some((p) => /no link line/.test(p)));
  assert.ok(shippedChangelogProblems(good, full, { ...demoManifest, version: '2.4.0' }, 2).some((p) => /not the package's 2\.4\.0/.test(p)));
  const skipped = trimChangelog(demoChangelog(['2.3.0', '2.1.0']), demoManifest, 2);
  assert.ok(shippedChangelogProblems(skipped, full, demoManifest, 2).some((p) => /not the newest/.test(p)));
});

test('a release-day changelog without [Unreleased], and one shorter than the kept count', () => {
  const noUnreleased = demoChangelog(['2.3.0', '2.2.0', '2.1.0'], { unreleased: false });
  const cut = trimChangelog(noUnreleased, demoManifest, 2);
  assert.deepEqual(changelogSections(cut).sections.map((s) => s.version), ['2.3.0', '2.2.0']);
  assert.deepEqual(shippedChangelogProblems(cut, noUnreleased, demoManifest, 2), []);

  const short = demoChangelog(['2.3.0']);
  const all = trimChangelog(short, demoManifest);
  assert.deepEqual(changelogSections(all).sections.map((s) => s.version), ['Unreleased', '2.3.0']);
  assert.deepEqual(shippedChangelogProblems(all, short, demoManifest), []);
  assert.ok(all.startsWith('# Changelog\n\nAll notable changes.\n\n' + linkLine(demoManifest) + '\n\n## [Unreleased]\n'));
});

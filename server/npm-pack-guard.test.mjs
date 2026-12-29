/**
 * Publish-time guard for the npm tarball (there is deliberately no CI — this
 * runs inside `npm test`, which the release script requires to pass before
 * `npm publish`). Fails closed: anything secret-shaped or test-shaped in the
 * pack list is a failure, as is silent bloat past the recorded ceilings.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CHANGELOG, trimChangelog } from '../scripts/changelog-trim.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The entry ceiling is a deliberate budget, not a mark just above the last
// measurement: raise it deliberately (with a changelog entry), by hand, in a
// change that is reviewed for it, never as a side effect of a feature and
// never because a run went red. At this change the pack had 1240 entries
// (60 free, 95.38 % used).
// History: 450 until 2026-10-13; 781 with the browser libraries in
// server/public/vendor (2026-11-23); then raised with nearly every merge that
// shipped a file, up to 1240 on 2026-12-28. 1300 since 2026-12-29.
const MAX_ENTRIES = 1300;
// The size ceiling (20 MiB) is the same kind of budget, raised the same way.
// It counts the shipped bytes: the dry run's unpacked size with the cut
// changelog in place of the full one (shippedUnpackedSize). At this change
// the pack had 19,427,542 shipped bytes (1,543,978 free, 92.64 % used).
// History: 6.25 MiB until 2026-10-07; 14 MiB with server/public/vendor
// (2026-11-23); 18 MiB on 2026-12-25; then a few hundred bytes above each
// merge's measurement, up to 19,428,100 on 2026-12-28. 20 MiB since 2026-12-29.
const MAX_UNPACKED_BYTES = 20_971_520;
// A measure that has used this share of its ceiling gets a warning in the test
// output; only going over the ceiling fails.
const WARN_PERCENT = 98;

const FORBIDDEN = [
  { name: 'config file', pattern: /(^|\/)config\.json$/ },
  { name: 'database', pattern: /\.db(-wal|-shm)?$/ },
  { name: 'env file', pattern: /(^|\/)\.env/ },
  { name: 'test file', pattern: /\.(test|spec)\.mjs$/ },
  { name: 'test harness', pattern: /-test-harness\.mjs$/ },
  { name: 'test fixture module', pattern: /-test-fixtures\.mjs$/ },
  { name: 'test fixture', pattern: /(^|\/)fixtures\// },
  { name: 'server data', pattern: /^server\/(data|logs|backups)\// },
  { name: 'upload payload', pattern: /^server\/uploads\/(?!README\.md$)./ },
  { name: 'repo test tree', pattern: /^tests\// },
  { name: 'docs/screenshots', pattern: /^docs\// },
  { name: 'playground', pattern: /^playground\// },
  { name: 'secret-shaped file', pattern: /(token|secret|credential|apikey|api-key)[^/]*\.(json|txt|pem|key)$/i },
];

/** The unpacked size of the release tarball: the dry run's, with the cut changelog. */
function shippedUnpackedSize(pack) {
  const full = pack.files.find((f) => f.path === CHANGELOG);
  assert.ok(full, `the pack list has no ${CHANGELOG}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const cut = Buffer.byteLength(trimChangelog(fs.readFileSync(path.join(repoRoot, CHANGELOG), 'utf8'), manifest));
  return pack.unpackedSize - full.size + cut;
}

/**
 * Where a measure stands against its ceiling: 'ok', 'near' (WARN_PERCENT of the
 * ceiling used, or more) or 'over', with the line that names it.
 */
function budgetUse(measure, value, ceiling) {
  const state = value > ceiling ? 'over' : value * 100 >= ceiling * WARN_PERCENT ? 'near' : 'ok';
  const share = ((value / ceiling) * 100).toFixed(2);
  return { state, line: `${measure}: ${value} of the ceiling ${ceiling}, ${share} % used` };
}

let packList = null;

// One dry run for the whole file.
function readPackList() {
  if (packList) return packList;
  // On win32 npm is npm.cmd, which execFileSync only resolves through a shell;
  // the arguments are static strings, so shell interpolation has nothing to bite.
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    shell: process.platform === 'win32', // host-platform: npm.cmd needs a shell; this test really invokes the host npm
    // npm pack --json still writes human noise to stderr; stdout is the JSON.
  });
  const pack = firstPackResult(JSON.parse(raw));
  assert.ok(pack?.files?.length, 'npm pack returned no file list');
  packList = pack;
  return pack;
}

// npm 11 prints an array of packs, npm 12 an object keyed by package name.
function firstPackResult(parsed) {
  return Array.isArray(parsed) ? parsed[0] : Object.values(parsed || {})[0];
}

test('the pack list is read from npm 11 and npm 12 output alike', () => {
  const pack = { name: '@oar-sh/oar', files: [{ path: 'package.json' }] };
  assert.equal(firstPackResult([pack]), pack);
  assert.equal(firstPackResult({ '@oar-sh/oar': pack }), pack);
});

test('npm tarball contains no secrets, state, or tests, and stays lean', () => {
  const pack = readPackList();
  const paths = pack.files.map((f) => String(f.path));

  const violations = [];
  for (const file of paths) {
    for (const rule of FORBIDDEN) {
      if (rule.pattern.test(file)) violations.push(`${file} (${rule.name})`);
    }
  }
  assert.deepEqual(violations, [], `forbidden entries in the npm tarball:\n${violations.join('\n')}`);

  for (const required of ['bin/oar.js', 'server/server.js', 'README.md', 'CHANGELOG.md', 'LICENSE', 'package.json']) {
    assert.ok(paths.includes(required), `tarball is missing ${required}`);
  }
  // The browser libraries the page loads from this relay, not from a CDN:
  // every file the vendor manifest lists, and the manifest itself.
  const vendorManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'server/public/vendor/manifest.json'), 'utf8'));
  assert.ok(vendorManifest.files.length > 0, 'the vendor manifest lists no files');
  for (const entry of [{ package: '.', version: '', path: 'manifest.json' }, ...vendorManifest.files]) {
    const rel = entry.package === '.' ? 'manifest.json' : `${entry.package}@${entry.version}/${entry.path}`;
    assert.ok(paths.includes(`server/public/vendor/${rel}`), `tarball is missing server/public/vendor/${rel}`);
  }
  // The pins the relay installs the agent SDKs (and koffi) from.
  for (const required of [
    'server/agent-sdks/claude/pin.json', 'server/agent-sdks/claude/pin-lock.json', 'server/agent-sdks/claude/entry.mjs',
    'server/agent-sdks/cursor/pin.json', 'server/agent-sdks/cursor/pin-lock.json', 'server/agent-sdks/cursor/entry.mjs',
    'server/agent-sdks/cursor/entry-sqlite.mjs',
    'server/agent-sdks/koffi/pin.json', 'server/agent-sdks/koffi/pin-lock.json', 'server/agent-sdks/koffi/entry.cjs',
  ]) {
    assert.ok(paths.includes(required), `tarball is missing ${required}`);
  }
  // One npm manifest, the package's own: dependency scanners read every
  // package.json in a tarball, and a pins folder's would list the SDKs as
  // dependencies of OAR (the pins ship as pin.json and pin-lock.json).
  // A pack of the checkout has no shrinkwrap: only scripts/pack-release.mjs
  // writes one, into the release tarball (tests/npm-policy/packed-install.test.mjs).
  // pnpm's lock and settings are the checkout's, like package-lock.json was.
  const manifests = paths.filter((p) => /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(p));
  assert.deepEqual(manifests, ['package.json'], `npm manifests besides the package's own:\n${manifests.join('\n')}`);
  // A checkout's test SDK folder (npm run test:sdks) never ships.
  assert.ok(!paths.some((p) => p === '.oar-test-sdks' || p.startsWith('.oar-test-sdks/')), 'tarball ships the test SDK folder');
  // The repository's npm settings are for development only, as is a checkout-local pnpm.
  assert.ok(!paths.some((p) => /(^|\/)\.npmrc$/.test(p)), 'tarball ships an .npmrc');
  assert.ok(!paths.some((p) => p.startsWith('.tools/')), 'tarball ships the checkout-local tools folder');
  // The Copilot CLI extension is gone: Copilot runs on the SDK worker.
  assert.ok(
    !paths.some((p) => p.startsWith('.github/')),
    'tarball ships files from .github/',
  );
  // A checkout's database backups (server/backups) never go into the package.
  const { files = [] } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.ok(files.includes('!server/backups/'), 'package.json files must leave out server/backups/');
  // Developer documentation lives on GitHub, not in the package.
  for (const absent of ['server/README.md']) {
    assert.ok(!paths.includes(absent), `tarball ships ${absent}, which belongs on GitHub only`);
  }
  // No install script of OAR's own: npm 12 skips one the user did not
  // allow, and package scanners flag every package that has one. The SQLite
  // binding of a platform without a prebuilt one is built by OAR itself
  // (native-addon-build-service.mjs).
  const { scripts = {} } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assert.equal(scripts[hook], undefined, `package.json must have no ${hook} script`);
  }

  assert.ok(
    pack.entryCount <= MAX_ENTRIES,
    `tarball grew to ${pack.entryCount} entries (ceiling ${MAX_ENTRIES}) — raise deliberately or trim 'files'`,
  );
  // The dry run packs the checkout with the full changelog; the release pack
  // (scripts/pack-release.mjs) ships the cut copy instead, so the ceiling
  // counts that copy's size in place of the full file's.
  const shipped = shippedUnpackedSize(pack);
  assert.ok(
    shipped <= MAX_UNPACKED_BYTES,
    `tarball grew to ${shipped} bytes unpacked (ceiling ${MAX_UNPACKED_BYTES})`,
  );
});

test('a measure is near its ceiling from 98 % of it, and over only past it', () => {
  assert.equal(WARN_PERCENT, 98);
  assert.equal(budgetUse('entries', 979, 1000).state, 'ok');
  assert.equal(budgetUse('entries', 980, 1000).state, 'near');
  assert.equal(budgetUse('entries', 981, 1000).state, 'near');
  assert.equal(budgetUse('entries', 1000, 1000).state, 'near');
  assert.equal(budgetUse('entries', 1001, 1000).state, 'over');
  // A 98 % line that is no whole number: 1300 entries, 1274 of them.
  assert.equal(budgetUse('entries', 1273, 1300).state, 'ok');
  assert.equal(budgetUse('entries', 1274, 1300).state, 'near');
  assert.equal(budgetUse('shipped bytes', 20_552_089, 20_971_520).state, 'ok');
  assert.equal(budgetUse('shipped bytes', 20_552_090, 20_971_520).state, 'near');
  assert.equal(budgetUse('shipped bytes', 20_971_521, 20_971_520).state, 'over');
  // The line names the measure, the value, the ceiling and the share used.
  assert.equal(budgetUse('entries', 980, 1000).line, 'entries: 980 of the ceiling 1000, 98.00 % used');
  assert.equal(
    budgetUse('shipped bytes', 20_971_521, 20_971_520).line,
    'shipped bytes: 20971521 of the ceiling 20971520, 100.00 % used',
  );
});

test('a pack within 2 % of a ceiling gets a warning and passes', (t) => {
  const pack = readPackList();
  const uses = [
    budgetUse('entries', pack.entryCount, MAX_ENTRIES),
    budgetUse('shipped bytes', shippedUnpackedSize(pack), MAX_UNPACKED_BYTES),
  ];
  for (const use of uses) {
    // Going over fails in the test above; here it is told, like the last 2 %.
    if (use.state !== 'ok') t.diagnostic(`WARNING: the npm pack is ${use.state} a ceiling: ${use.line}`);
  }
});

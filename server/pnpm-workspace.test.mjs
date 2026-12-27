// The checkout installs with pnpm 11 from pnpm-lock.yaml. pnpm-workspace.yaml
// holds the install policy .npmrc holds for npm: the release age, no install
// scripts, no build, registry packages only. These tests hold every setting,
// the one-version age exception and its expiry, and that the checkout keeps
// no package-lock.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseYamlSubset } from '../shared/pipeline-yaml.mjs';
import { PNPM_LOCK, pnpmLockProblems, readPnpmLock, resolutionProblem, shrinkwrapFromPnpmLock } from '../scripts/pnpm-lock.mjs';
import { installedPackages, isPnpmTree, pnpmNeedsBuild, runPnpm, skipOrFailInCi } from '../tests/helpers/pnpm-installed-tree.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = 'pnpm-workspace.yaml';
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const workspaceText = () => read(WORKSPACE);
const workspace = () => parseYamlSubset(workspaceText()).value;
const manifest = () => JSON.parse(read('package.json'));
const lockText = () => read(PNPM_LOCK);

// The pnpm the checkout runs, and the sha512 of its registry tarball.
const PNPM_VERSION = '11.29.1';
const PNPM_INTEGRITY = 'sha512-wTrf2/a6mt25cUyk3JU4gZ1JwW7T8UL/HVCcJZ34JTePaISqbGc7DGfe1dCOfKXgUjk6TWOPcu85gUcpiYNscw==';

test('pnpm-workspace.yaml holds every install setting', () => {
  const { minimumReleaseAgeExclude, ...settings } = workspace();
  assert.ok(Array.isArray(minimumReleaseAgeExclude), 'minimumReleaseAgeExclude is a list (empty when no exception is needed)');
  assert.deepEqual(settings, {
    minimumReleaseAge: 30240,
    trustPolicy: 'no-downgrade',
    blockExoticSubdeps: true,
    ignoreScripts: true,
    strictDepBuilds: true,
    dangerouslyAllowAllBuilds: false,
    allowBuilds: { 'better-sqlite3': false, fsevents: false },
    saveExact: true,
    updateNotifier: false,
    overrides: { 'source-map-js': '1.2.2' },
  });
  // 21 days, as .npmrc's min-release-age=21.
  assert.equal(settings.minimumReleaseAge, 21 * 24 * 60);
  assert.match(read('.npmrc'), /^min-release-age=21$/m);
  // package.json overrides are not read by pnpm: they live here, and the lock carries them.
  assert.equal(manifest().overrides, undefined, 'overrides go into pnpm-workspace.yaml');
  assert.deepEqual(parseYamlSubset(lockText().split(/^---$/m)[0]).value.overrides, settings.overrides);
});

test('package.json pins pnpm by version and hash, and no other package manager', () => {
  const pkg = manifest();
  const match = /^pnpm@(\d+\.\d+\.\d+)\+sha512\.([0-9a-f]{128})$/.exec(pkg.packageManager || '');
  assert.ok(match, `packageManager is pnpm@<version>+sha512.<hex>, not ${pkg.packageManager}`);
  assert.equal(match[1], PNPM_VERSION);
  assert.equal(match[2], Buffer.from(PNPM_INTEGRITY.slice('sha512-'.length), 'base64').toString('hex'));
  assert.equal(pkg.devEngines, undefined, 'devEngines would make pnpm refuse or warn on the npm the release pack runs');
});

// An install script never runs: no allowBuilds value is true, nothing allows
// every build, and a package that wants a build fails the install until it is
// named here (false: pnpm installs it without the build).
test('allowBuilds allows no build', () => {
  const settings = workspace();
  assert.ok(settings.allowBuilds && typeof settings.allowBuilds === 'object', 'allowBuilds is a map');
  assert.deepEqual(Object.entries(settings.allowBuilds).filter(([, value]) => value !== false), [], 'every allowBuilds value is false');
  assert.equal(settings.dangerouslyAllowAllBuilds, false);
  assert.equal(settings.ignoreScripts, true);
  assert.equal(settings.strictDepBuilds, true);
});

const hostLibc = () => (process.platform !== 'linux' ? null // host-platform: which lock entries pnpm skipped on this host
  : process.report?.getReport?.().header?.glibcVersionRuntime ? 'glibc' : 'musl');

/** True when a lock entry's os, cpu or libc list leaves this host out (pnpm then skips it). */
function excludesHost(pkg, host = { os: process.platform, cpu: process.arch, libc: hostLibc() }) { // host-platform: the installed tree is this host's
  const leavesOut = (list, value) => {
    if (!Array.isArray(list) || !list.length || value === null) return false;
    const allowed = list.filter((item) => !String(item).startsWith('!'));
    return list.includes(`!${value}`) || (allowed.length > 0 && !allowed.includes(value));
  };
  return leavesOut(pkg.os, host.os) || leavesOut(pkg.cpu, host.cpu) || leavesOut(pkg.libc, host.libc);
}

/** What allowBuilds misses or names in vain, against the installed packages and the lock. */
function allowBuildsProblems({ allowBuilds, installed, lockPackages, host }) {
  const problems = [];
  const keys = new Set(Object.keys(allowBuilds || {}));
  const builders = new Set(installed.filter((pkg) => pkg.needsBuild).map((pkg) => pkg.name));
  const installedNames = new Set(installed.map((pkg) => pkg.name));
  for (const name of [...builders].sort()) if (!keys.has(name)) problems.push(`${name} has an install script or a binding.gyp and is not in allowBuilds`);
  for (const name of [...keys].sort()) {
    if (installedNames.has(name)) {
      if (!builders.has(name)) problems.push(`${name} is in allowBuilds but needs no build`);
      continue;
    }
    const entries = lockPackages.filter((pkg) => pkg.name === name);
    if (!entries.length) problems.push(`${name} is in allowBuilds but not in the lock`);
    else if (!entries.every((pkg) => excludesHost(pkg, host))) problems.push(`${name} is in allowBuilds and in the lock for this host, but not installed`);
  }
  return problems;
}

test('allowBuilds names exactly the installed packages that want a build', (t) => {
  if (!isPnpmTree(repoRoot)) return skipOrFailInCi(t, 'node_modules is not a pnpm tree (run pnpm install --frozen-lockfile)');
  const installed = installedPackages(repoRoot).map((pkg) => ({ name: pkg.name, needsBuild: pnpmNeedsBuild(pkg) }));
  assert.ok(installed.length > 0, 'the pnpm tree holds packages');
  const lock = readPnpmLock(lockText());
  assert.deepEqual(allowBuildsProblems({ allowBuilds: workspace().allowBuilds, installed, lockPackages: Object.values(lock.packages) }), []);
});

test('the allowBuilds check (fixtures)', () => {
  const host = { os: 'linux', cpu: 'x64', libc: 'glibc' };
  const lockPackages = [{ name: 'demo-native' }, { name: 'demo-mac', os: ['darwin'] }, { name: 'demo-plain' }];
  const check = (allowBuilds, installed) => allowBuildsProblems({ allowBuilds, installed, lockPackages, host });
  assert.deepEqual(check({ 'demo-native': false, 'demo-mac': false }, [{ name: 'demo-native', needsBuild: true }, { name: 'demo-plain', needsBuild: false }]), []);
  assert.match(check({}, [{ name: 'demo-native', needsBuild: true }])[0], /demo-native has an install script/);
  assert.match(check({ 'demo-plain': false }, [{ name: 'demo-plain', needsBuild: false }])[0], /needs no build/);
  assert.match(check({ 'demo-gone': false }, [])[0], /not in the lock/);
  assert.match(check({ 'demo-native': false }, [])[0], /in the lock for this host, but not installed/);
  assert.equal(excludesHost({ os: ['!linux'] }, host), true);
  assert.equal(excludesHost({ cpu: ['arm64'] }, host), true);
  assert.equal(excludesHost({ os: ['linux', 'darwin'], libc: ['glibc'] }, host), false);
});

test('a missing pnpm tree or pnpm skips locally and fails under CI', () => {
  const saved = process.env.CI;
  try {
    process.env.CI = 'true';
    assert.throws(() => skipOrFailInCi({ skip: () => assert.fail('skipped under CI') }, 'demo reason'), /demo reason \(CI is set/);
    delete process.env.CI;
    let skipped = null;
    skipOrFailInCi({ skip: (reason) => { skipped = reason; } }, 'demo reason');
    assert.equal(skipped, 'demo reason');
  } finally {
    if (saved === undefined) delete process.env.CI;
    else process.env.CI = saved;
  }
});

// The release age exception: each entry of minimumReleaseAgeExclude is one
// exact name@version with its publish time as a trailing "# published" comment.
// pnpm reads no comment, so this line reader takes them from the text.
function readAgeExcludes(text) {
  const lines = String(text).split(/\r?\n/);
  const start = lines.findIndex((line) => /^minimumReleaseAgeExclude:/.test(line));
  if (start < 0) return [];
  const out = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(#.*)?$/.test(line)) continue;
    const item = /^\s+-\s+(['"]?)([^'"\s#]+)\1\s*(?:#\s*(.*))?$/.exec(line);
    if (!item) break;
    const published = /^published\s+(\S+)\s*$/.exec(item[3] || '');
    out.push({ entry: item[2], published: published ? published[1] : null, line: index + 1 });
  }
  return out;
}

const EXACT_ENTRY = /^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)@(\d+\.\d+\.\d+(?:-[\w.]+)?)$/;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z$/;

/** Why the age exceptions or the workflows' --min-release-age-exclude flags cannot stay. */
function ageExcludeProblems({ excludes, ageMinutes, now, known, flags }) {
  const problems = [];
  for (const { entry, published, line } of excludes) {
    const where = `${WORKSPACE}:${line} ${entry}`;
    const exact = EXACT_ENTRY.exec(entry);
    if (!exact) problems.push(`${where} is not one exact name@version`);
    else if (!known.has(entry)) problems.push(`${where} is neither packageManager's pnpm nor a version in ${PNPM_LOCK}`);
    if (!published || !ISO_TIME.test(published) || Number.isNaN(Date.parse(published))) {
      problems.push(`${where} has no "# published <ISO time>" comment`);
      continue;
    }
    const aged = Date.parse(published) + ageMinutes * 60_000;
    if (now >= aged) problems.push(`${where} is past the release age since ${new Date(aged).toISOString()}: remove the entry (and any --min-release-age-exclude flag for it)`);
  }
  const names = new Set(excludes.map(({ entry }) => EXACT_ENTRY.exec(entry)?.[1]).filter(Boolean));
  for (const { file, name } of flags) {
    if (!names.has(name)) problems.push(`${file} passes --min-release-age-exclude=${name}, which has no entry in ${WORKSPACE}`);
  }
  return problems;
}

function workflowFlags() {
  const dir = path.join(repoRoot, '.github', 'workflows');
  if (!fs.existsSync(dir)) return [];
  const flags = [];
  for (const name of fs.readdirSync(dir).filter((file) => /\.ya?ml$/.test(file)).sort()) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const match of text.matchAll(/--min-release-age-exclude[= ](\S+)/g)) flags.push({ file: `.github/workflows/${name}`, name: match[1] });
  }
  return flags;
}

test('every release age exception is exact, known, dated, and younger than the age rule', () => {
  const text = workspaceText();
  const excludes = readAgeExcludes(text);
  const settings = workspace();
  assert.deepEqual(excludes.map(({ entry }) => entry), settings.minimumReleaseAgeExclude, 'the line reader reads the list pnpm reads');
  const known = new Set(readPnpmLock(lockText()).entries.map(({ name, version }) => `${name}@${version}`));
  known.add(manifest().packageManager.split('+')[0]);
  assert.deepEqual(ageExcludeProblems({ excludes, ageMinutes: settings.minimumReleaseAge, now: Date.now(), known, flags: workflowFlags() }), []);
});

test('the release age exception check (fixtures)', () => {
  const known = new Set(['pnpm@11.29.1', 'demo@1.0.0']);
  const day = 24 * 60 * 60_000;
  const now = Date.parse('2026-12-20T00:00:00Z');
  const check = (text, flags = []) => ageExcludeProblems({ excludes: readAgeExcludes(text), ageMinutes: 30240, now, known, flags });
  const young = 'minimumReleaseAgeExclude:\n  - pnpm@11.29.1  # published 2026-12-10T19:51:31Z\n\ntrustPolicy: no-downgrade\n';
  assert.deepEqual(readAgeExcludes(young), [{ entry: 'pnpm@11.29.1', published: '2026-12-10T19:51:31Z', line: 2 }]);
  assert.deepEqual(check(young), []);
  // An entry without a workflow flag is fine; a flag without an entry is not.
  assert.deepEqual(check(young, [{ file: 'ci.yml', name: 'pnpm' }]), []);
  assert.match(check(young, [{ file: 'ci.yml', name: 'demo' }])[0], /ci\.yml passes --min-release-age-exclude=demo, which has no entry/);
  assert.match(check('minimumReleaseAgeExclude: []\n', [{ file: 'ci.yml', name: 'pnpm' }])[0], /no entry/);
  // Expiry: 21 days after its publish time the entry has to go.
  const old = `minimumReleaseAgeExclude:\n  - demo@1.0.0  # published ${new Date(now - 21 * day).toISOString()}\n`;
  assert.match(check(old)[0], /is past the release age since 2026-12-20T00:00:00\.000Z/);
  assert.deepEqual(check(`minimumReleaseAgeExclude:\n  - demo@1.0.0  # published ${new Date(now - 21 * day + 60_000).toISOString()}\n`), []);
  assert.match(check('minimumReleaseAgeExclude:\n  - demo@1.0.0\n')[0], /no "# published <ISO time>" comment/);
  assert.match(check('minimumReleaseAgeExclude:\n  - demo@1.0.0  # published last week\n')[0], /no "# published/);
  assert.match(check('minimumReleaseAgeExclude:\n  - demo  # published 2026-12-19T00:00:00Z\n')[0], /not one exact name@version/);
  assert.match(check('minimumReleaseAgeExclude:\n  - demo@^1.0.0  # published 2026-12-19T00:00:00Z\n')[0], /not one exact name@version/);
  assert.match(check('minimumReleaseAgeExclude:\n  - demo@2.0.0  # published 2026-12-19T00:00:00Z\n')[0], /neither packageManager's pnpm nor a version/);
});

test('the checkout has no package-lock.json: not on disk, not tracked, ignored', () => {
  assert.ok(!fs.existsSync(path.join(repoRoot, 'package-lock.json')), 'package-lock.json at the root: the lock is pnpm-lock.yaml (delete it; install with pnpm)');
  assert.ok(fs.existsSync(path.join(repoRoot, PNPM_LOCK)));
  const tracked = spawnSync('git', ['ls-files', '--', 'package-lock.json'], { cwd: repoRoot, encoding: 'utf8' });
  if (tracked.status === 0) assert.equal(tracked.stdout.trim(), '', 'package-lock.json is tracked');
  assert.match(read('.gitignore'), /^\/package-lock\.json$/m);
});

// pnpm stores no registry URL: every resolution is an integrity alone, never
// a tarball URL, a git repository or a folder (.npmrc's allow-git=none and
// allow-remote=none). A patched dependency would install other code than the
// registry's under the same version.
function patchProblems(lockTextValue, workspaceValue) {
  const problems = [];
  if (/^patchedDependencies:/m.test(lockTextValue)) problems.push(`${PNPM_LOCK} has patchedDependencies`);
  if (/patch_hash=/.test(lockTextValue)) problems.push(`${PNPM_LOCK} has a patch_hash key`);
  if (workspaceValue?.patchedDependencies !== undefined) problems.push(`${WORKSPACE} has patchedDependencies`);
  return problems;
}

test('every lock entry resolves by integrity alone, and nothing is patched', () => {
  const text = lockText();
  assert.deepEqual(pnpmLockProblems(readPnpmLock(text)), []);
  assert.deepEqual(patchProblems(text, workspace()), []);
  assert.equal(manifest().pnpm, undefined, 'no "pnpm" settings in package.json: they go into pnpm-workspace.yaml');
});

test('the resolution and patch checks (fixtures)', () => {
  assert.equal(resolutionProblem({ integrity: 'sha512-YQ==' }), null);
  assert.match(resolutionProblem({ integrity: 'sha512-YQ==', tarball: 'https://example.com/demo-1.0.0.tgz' }), /resolves to a tarball/);
  assert.match(resolutionProblem({ type: 'git', repo: 'https://example.com/demo.git', commit: 'a'.repeat(40) }), /resolves to a git repository/);
  assert.match(resolutionProblem({ type: 'directory', directory: '../demo' }), /resolves to a folder/);
  assert.match(resolutionProblem({ integrity: 'sha1-YQ==' }), /no sha512 integrity/);
  assert.deepEqual(patchProblems('lockfileVersion: \'9.0\'\n', {}), []);
  assert.match(patchProblems('patchedDependencies:\n  demo: {}\n', {})[0], /has patchedDependencies/);
  assert.match(patchProblems('  demo@1.0.0(patch_hash=abc):\n', {})[0], /patch_hash/);
  assert.match(patchProblems('', { patchedDependencies: { demo: 'patches/demo.patch' } })[0], /pnpm-workspace\.yaml has patchedDependencies/);
});

/** name@version of every package in `pnpm list --json` output. */
function listedPackages(listJson) {
  const out = new Set();
  const walk = (deps) => {
    for (const [alias, dep] of Object.entries(deps || {})) {
      out.add(`${dep.from || alias}@${dep.version}`);
      walk(dep.dependencies);
      walk(dep.optionalDependencies);
    }
  };
  for (const project of listJson) {
    walk(project.dependencies);
    walk(project.optionalDependencies);
  }
  return out;
}

test('the shipped shrinkwrap holds exactly the packages pnpm installed for production', (t) => {
  if (!isPnpmTree(repoRoot)) return skipOrFailInCi(t, 'node_modules is not a pnpm tree (run pnpm install --frozen-lockfile)');
  const listed = runPnpm(['list', '--prod', '--json', '--depth', 'Infinity'], { cwd: repoRoot });
  if (listed.error || listed.status !== 0) {
    return skipOrFailInCi(t, `pnpm list did not run (${listed.error?.message || `exit ${listed.status}: ${String(listed.stderr).trim().split(/\r?\n/)[0]}`}); put pnpm ${PNPM_VERSION} on PATH`);
  }
  const wrap = shrinkwrapFromPnpmLock(readPnpmLock(lockText()), manifest());
  const shipped = new Set(Object.entries(wrap.packages).filter(([place]) => place)
    .map(([place, entry]) => `${entry.name || place.slice(place.lastIndexOf('node_modules/') + 'node_modules/'.length)}@${entry.version}`));
  assert.deepEqual([...listedPackages(JSON.parse(listed.stdout))].sort(), [...shipped].sort());
});

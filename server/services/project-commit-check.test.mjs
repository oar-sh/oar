'use strict';

// The commit check against real git, in fixture repos under the system temp
// directory, and against a fake git (a node script) for the failures real
// git does not produce on demand (a hang, dubious ownership, odd exits).

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  COMMIT_CHECK_LIMIT,
  COMMIT_CHECK_PENDING_REASONS,
  CommitCheckInputError,
  buildGitArgs,
  buildGitEnv,
  commitCheckEvidence,
  commitCheckRefusalHint,
  createCommitChecker,
  isValidBranchName,
  isValidRefName,
  normalizeRepoUrl,
  parseGitVersion,
  readPartialCloneConfig,
  readRefTip,
  readRemoteUrls,
  remoteTrackingRef,
  resolveGitBinary,
  withRefusalHint,
} from './project-commit-check.mjs';

const IS_WINDOWS = process.platform === 'win32'; // host-platform: real git and process trees of this machine
const HEX_A = 'a'.repeat(40);
const ABSENT_COMMIT = '1234567890abcdef1234567890abcdef12345678';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-check-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

let counter = 0;
function scratch(name) {
  counter += 1;
  const dir = path.join(ROOT, `${counter}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// git for building the fixtures: a scratch home and config, nothing of the user's.
const FIXTURE_HOME = scratch('home');
fs.writeFileSync(path.join(FIXTURE_HOME, 'gitconfig'), [
  '[user]', '\tname = Dev', '\temail = dev@example.com',
  '[init]', '\tdefaultBranch = main',
  '[protocol "file"]', '\tallow = always',
  '[core]', '\tautocrlf = false',
  '[advice]', '\tdetachedHead = false',
  '',
].join('\n'));
const FIXTURE_ENV = {
  PATH: process.env.PATH,
  HOME: FIXTURE_HOME,
  ...(IS_WINDOWS ? { SYSTEMROOT: process.env.SystemRoot } : {}),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(FIXTURE_HOME, 'gitconfig'),
};

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    env: FIXTURE_ENV, encoding: 'utf8', windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitStatus(cwd, ...args) {
  return spawnSync('git', ['-C', cwd, ...args], { env: FIXTURE_ENV, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
}

const REAL_GIT = parseGitVersion(execFileSync('git', ['--version'], { env: FIXTURE_ENV, encoding: 'utf8' }));
const REAL_GIT_HAS_NO_LAZY_FETCH = REAL_GIT.major > 2 || (REAL_GIT.major === 2 && REAL_GIT.minor >= 44);

function commit(cwd, message) {
  git(cwd, 'commit', '--allow-empty', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

function forward(file) {
  return file.replace(/\\/g, '/');
}

function fileUrl(file) {
  return `file://${forward(file).replace(/^(?=[A-Za-z]:)/, '/')}`;
}

/** A bare remote and a clone of it: `pushed` on origin/main, `local` only on local main. */
function makeProject(name) {
  const dir = scratch(name);
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '-q', '--bare', bare);
  git(dir, 'clone', '-q', bare, work);
  // The project's name in each message: two projects made in one second get different ids.
  const first = commit(work, `${name}: first`);
  const pushed = commit(work, `${name}: second`);
  git(work, 'push', '-q', 'origin', 'main');
  const local = commit(work, `${name}: local only`);
  return { dir, bare, work, first, pushed, local, repo: { url: bare, branch: 'main' } };
}

function markerIn(dir, name = 'marker') {
  const markers = path.join(dir, 'markers');
  fs.mkdirSync(markers, { recursive: true });
  return path.join(markers, name);
}

const realChecker = createCommitChecker();

// --- fake git -------------------------------------------------------------

const FAKE_GIT_SOURCE = String.raw`
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const [mode, logFile, ...args] = process.argv.slice(2);
const at = args.indexOf('-C');
const cmd = at >= 0 ? args.slice(at + 2) : args;
const key = cmd.slice(0, 2).join(' ');
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, cmd: key, t: Date.now(), ...entry }) + '\n');
log({ phase: 'start', args, env: Object.keys(process.env), cwd: process.cwd() });
const out = (text) => process.stdout.write(text);
const fail = (code, text) => { process.stderr.write(text); process.exit(code); };
const ref = cmd.at(-1);
if (key === '--version') { out('git version 2.50.0\n'); process.exit(0); }
if (key === 'rev-parse --show-toplevel') {
  if (mode === 'dubious') fail(128, "fatal: detected dubious ownership in repository at '/home/dev/repo'\n");
  if (mode === 'hang') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    log({ phase: 'grandchild', grandchild: child.pid });
    setInterval(() => {}, 1000);
  } else if (mode === 'slow') {
    setTimeout(() => { log({ phase: 'end' }); out('/home/dev/repo\n'); process.exit(0); }, 300);
  } else { out('/home/dev/repo\n'); process.exit(0); }
} else if (key === 'rev-parse --show-object-format') { out('sha1\n'); process.exit(0); }
else if (key === 'rev-parse --is-shallow-repository') { out('false\n'); process.exit(0); }
else if (key === 'config --get-regexp') {
  if (mode === 'flood' && cmd[2].includes('promisor')) {
    out('remote.evil.promisor false\n'.repeat(5000));
    setInterval(() => {}, 1000);
  } else if (cmd[2].includes('promisor') || mode === 'slow') process.exit(1);
  out('remote.origin.url https://example.com/org/demo.git\nremote.backup.url git@example.com:org/demo\nremote.other.url https://example.com/org/else.git\nremote.-bad.url https://example.com/org/demo\n');
  process.exit(0);
} else if (key === 'cat-file -t') {
  if (mode === 'weird128') fail(128, 'fatal: unable to read /etc/private/thing: Input/output error\nsecond line\n');
  out('commit\n'); process.exit(0);
} else if (key === 'merge-base --is-ancestor') {
  if (mode === 'exit2') fail(2, 'error: something unexpected\n');
  if (mode === 'none-ok' && ref.includes('/origin/')) fail(128, 'fatal: Not a valid object name ' + ref + '\n');
  if (mode === 'unclean' && ref.includes('/origin/')) fail(2, 'hint: Support for <GIT_DIR>/info/grafts is deprecated\nhint:\nerror: something unexpected\n');
  if ((mode === 'all-clean' || mode.startsWith('tip-')) && ref.includes('/origin/')) process.exit(1);
  if (mode === 'unclean-then-ok' && ref.includes('/backup/')) fail(2, 'error: something unexpected\n');
  if (ref.includes('/backup/')) process.exit(1);
  process.exit(0);
} else if (key === 'config --get') {
  if (mode === 'hang') setInterval(() => {}, 1000);
  else { out('https://user:fake-token@example.com/example-org/demo.git\n'); process.exit(0); }
} else if (key === 'symbolic-ref --short') { out('feat/x\n'); process.exit(0); }
else if (cmd[0] === 'for-each-ref') {
  if (mode === 'tip-hang') setInterval(() => {}, 1000);
  else if (mode === 'tip-fail') fail(128, 'fatal: something unexpected\n');
  else { out(ref + '/below ' + 'e'.repeat(40) + ' 1700000000\n' + ref + ' ' + 'd'.repeat(40) + ' 1764579600\n'); process.exit(0); }
}
else { fail(129, 'fake git: unknown command ' + cmd.join(' ') + '\n'); }
`;

const FAKE_DIR = scratch('fake-git');
const FAKE_GIT = path.join(FAKE_DIR, 'fake-git.mjs');
fs.writeFileSync(FAKE_GIT, FAKE_GIT_SOURCE);

function fakeChecker(mode, options = {}) {
  counter += 1;
  const logFile = path.join(FAKE_DIR, `${mode}-${counter}.log`);
  fs.writeFileSync(logFile, '');
  const checker = createCommitChecker({ gitFile: process.execPath, gitPrefixArgs: [FAKE_GIT, mode, logFile], ...options });
  const entries = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { checker, entries };
}

const FAKE_REPO = { url: 'https://example.com/org/demo', branch: 'main' };

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitGone(pids, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!pids.some(isAlive)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !pids.some(isAlive);
}

// --- pure parts -----------------------------------------------------------

test('normalizeRepoUrl: one key for the spellings of one repository', () => {
  const same = [
    'https://example.com/org/demo.git',
    'https://example.com/org/demo',
    'https://example.com/org/demo/',
    'https://user:token@Example.COM/org/demo.git',
    'https://example.com:443/org/demo.git',
    'http://example.com:80/org/demo',
    'ssh://git@example.com/org/demo.git',
    'ssh://git@example.com:22/org/demo.git',
    'git+ssh://git@example.com/org/demo',
    'git@example.com:org/demo.git',
    'example.com:org/demo.git/',
    'git://example.com/org/demo.git',
  ];
  for (const url of same) assert.equal(normalizeRepoUrl(url), 'example.com/org/demo', url);
  assert.equal(normalizeRepoUrl('https://example.com:8443/org/demo.git'), 'example.com:8443/org/demo');
  assert.equal(normalizeRepoUrl('ssh://git@example.com:2222/org/demo.git'), 'example.com:2222/org/demo');
  assert.notEqual(normalizeRepoUrl('https://example.com/org/other'), normalizeRepoUrl('https://example.com/org/demo'));
  assert.notEqual(normalizeRepoUrl('https://example.org/org/demo'), normalizeRepoUrl('https://example.com/org/demo'));
  // Local paths, POSIX and win32 shapes, and file:// URLs.
  assert.equal(normalizeRepoUrl('/home/dev/repos/demo.git'), 'file:/home/dev/repos/demo');
  assert.equal(normalizeRepoUrl('file:///home/dev/repos/demo.git/'), 'file:/home/dev/repos/demo');
  assert.equal(normalizeRepoUrl('C:\\Users\\dev\\demo.git'), 'file:c:/Users/dev/demo'); // win32 path shape
  assert.equal(normalizeRepoUrl('file:///C:/Users/dev/demo.git'), 'file:c:/Users/dev/demo'); // win32 path shape
  for (const bad of ['', '   ', null, 42, 'https://example.com/\nx', 'https:///org/demo']) {
    assert.equal(normalizeRepoUrl(bad), null, String(bad));
  }
});

test('branch and ref names follow the ref-name rules, checked in JS', () => {
  for (const good of ['main', 'release/1.2', 'feature/x-y_z', 'v1']) assert.equal(isValidBranchName(good), true, good);
  for (const bad of ['--output=x', '-x', 'a..b', 'main@{1}', '@', 'a b', 'a\u0001b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[b',
    'a\\b', '/a', 'a/', 'a//b', 'a.', '.a', 'a/.b', 'a.lock', 'a/b.lock', '', 'x'.repeat(2000), null]) {
    assert.equal(isValidBranchName(bad), false, String(bad));
  }
  assert.equal(isValidRefName('refs/remotes/origin/main'), true);
  assert.equal(remoteTrackingRef('origin', 'main'), 'refs/remotes/origin/main');
  // The remote part comes from the checkout's config: checked as a whole.
  for (const remote of ['-x', 'a..b', 'a\u0007', 'a b', '', 'x@{0}', 'a:b']) {
    assert.equal(remoteTrackingRef(remote, 'main'), null, JSON.stringify(remote));
  }
  assert.equal(remoteTrackingRef('origin', '--output=x'), null);
});

const TIP_FORMAT = '--format=%(refname) %(objectname) %(committerdate:unix)';

test('buildGitArgs: only the allowlist, with the hardening flags and -C in front', () => {
  const cwd = path.join(ROOT, 'repo');
  const prefix = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '-c', 'core.untrackedCache=false', '-C', cwd];
  const allowed = [
    ['rev-parse', '--show-object-format'],
    ['rev-parse', '--is-shallow-repository'],
    ['rev-parse', '--show-toplevel'],
    ['config', '--get-regexp', '^remote\\..*\\.url$'],
    ['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$'],
    ['cat-file', '-t', '--end-of-options', HEX_A],
    ['cat-file', '-t', '--end-of-options', 'b'.repeat(64)],
    ['merge-base', '--is-ancestor', '--end-of-options', HEX_A, 'refs/remotes/origin/main'],
    ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/main'],
    ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'],
    ['for-each-ref', TIP_FORMAT, 'refs/remotes/origin/main'],
  ];
  for (const args of allowed) assert.deepEqual(buildGitArgs(cwd, args), [...prefix, ...args]);
  assert.deepEqual(buildGitArgs(null, ['--version']), ['--version']);

  const refused = [
    ['fetch'], ['fetch', 'origin'], ['checkout', 'main'], ['status'], ['log'], ['show', HEX_A],
    ['rev-parse', '--show-object-format', 'extra'], ['rev-parse', 'HEAD'], ['rev-parse', '--verify', HEX_A],
    ['config', '--get-regexp', '.*'], ['config', '--add', 'x.y', 'z'], ['config', 'core.fsmonitor'],
    ['cat-file', '-t', HEX_A], ['cat-file', '-p', '--end-of-options', HEX_A], ['cat-file', '-t', '--end-of-options', 'abc'],
    ['cat-file', '-t', '--end-of-options', 'A'.repeat(40)],
    ['merge-base', '--is-ancestor', HEX_A, 'refs/remotes/origin/main'],
    ['merge-base', '--is-ancestor', '--end-of-options', HEX_A, 'refs/heads/main'],
    ['merge-base', '--is-ancestor', '--end-of-options', HEX_A, 'origin/main'],
    ['merge-base', '--is-ancestor', '--end-of-options', HEX_A, 'refs/remotes/origin/a..b'],
    ['merge-base', '--is-ancestor', '--end-of-options', HEX_A, 'refs/remotes/-x/main'],
    ['merge-base', '--is-ancestor', '--end-of-options', HEX_A, 'refs/remotes/origin/main', 'more'],
    ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], ['symbolic-ref', 'refs/remotes/origin/HEAD'],
    ['symbolic-ref', '-q', 'refs/heads/main'], ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'],
    ['-c', 'core.sshCommand=x', 'rev-parse', '--show-toplevel'], ['--exec-path'], [], ['rev-parse', 42],
    ['for-each-ref', TIP_FORMAT], ['for-each-ref', TIP_FORMAT, 'refs/heads/main'], ['for-each-ref', TIP_FORMAT, 'refs/remotes/'],
    ['for-each-ref', TIP_FORMAT, 'refs/remotes/origin/main', 'refs/remotes/origin/x'], ['for-each-ref', 'refs/remotes/origin/main'],
    ['for-each-ref', '--format=%(refname) %(objectname) %(signature)', 'refs/remotes/origin/main'],
    ['for-each-ref', TIP_FORMAT, 'refs/remotes/origin/*'],
  ];
  for (const args of refused) {
    assert.throws(() => buildGitArgs(cwd, args), { code: 'command_not_allowed' }, JSON.stringify(args));
  }
  assert.throws(() => buildGitArgs(cwd, ['--version']), { code: 'command_not_allowed' });
  assert.throws(() => buildGitArgs(null, ['rev-parse', '--show-toplevel']), { code: 'command_not_allowed' });
  assert.throws(() => buildGitArgs('', ['rev-parse', '--show-toplevel']), { code: 'command_not_allowed' });
});

const OWN_GIT_ENV = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_GRAFT_FILE', 'GIT_NO_LAZY_FETCH', 'GIT_OPTIONAL_LOCKS', 'GIT_PAGER'];
const RELAY_ENV = {
  PATH: '/usr/bin:/bin', HOME: '/home/dev', SystemRoot: 'C:\\Windows', // win32 value
  GIT_DIR: '/home/dev/elsewhere/.git', GIT_WORK_TREE: '/home/dev/elsewhere', GIT_INDEX_FILE: 'x',
  GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='touch x'", GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.sshCommand',
  GIT_CONFIG_VALUE_0: 'touch x', GIT_NAMESPACE: 'n', GIT_OBJECT_DIRECTORY: 'o', GIT_ALTERNATE_OBJECT_DIRECTORIES: 'a',
  GIT_SSH_COMMAND: 'touch x', GIT_EXEC_PATH: '/tmp', LD_PRELOAD: 'x.so', NODE_OPTIONS: '--require x',
};

test('buildGitEnv: built from scratch on linux and win32', () => {
  const linux = buildGitEnv({ platform: 'linux', env: RELAY_ENV, homedir: '/home/other' });
  assert.deepEqual(Object.keys(linux).sort(), ['HOME', 'PATH', ...OWN_GIT_ENV].sort());
  assert.equal(linux.PATH, '/usr/bin:/bin');
  assert.equal(linux.HOME, '/home/dev');
  assert.equal(linux.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(linux.GIT_GRAFT_FILE, '/dev/null');
  assert.equal(linux.GIT_NO_LAZY_FETCH, '1');
  assert.equal(linux.GIT_NO_REPLACE_OBJECTS, '1');
  assert.equal(linux.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(linux.GIT_TERMINAL_PROMPT, '0');
  assert.equal(linux.GIT_OPTIONAL_LOCKS, '0');
  assert.equal(linux.GIT_PAGER, 'cat');

  const { PATH: _path, HOME: _home, ...withoutPathAndHome } = RELAY_ENV;
  const win32 = buildGitEnv({ platform: 'win32', env: { ...withoutPathAndHome, Path: 'C:\\Git\\cmd' }, homedir: 'C:\\Users\\dev' });
  assert.deepEqual(Object.keys(win32).sort(), ['HOME', 'PATH', 'SYSTEMROOT', ...OWN_GIT_ENV].sort());
  assert.equal(win32.PATH, 'C:\\Git\\cmd'); // win32 value
  assert.equal(win32.HOME, 'C:\\Users\\dev'); // win32 value
  assert.equal(win32.SYSTEMROOT, 'C:\\Windows'); // win32 value
  assert.equal(win32.GIT_CONFIG_GLOBAL, 'NUL');
  assert.equal(win32.GIT_GRAFT_FILE, 'NUL');
});

test('resolveGitBinary: absolute PATH entries only, git.exe on win32, never a .cmd', () => {
  const files = new Set([
    path.posix.join('/opt/git/bin', 'git'),
    path.win32.join('C:\\Git\\cmd', 'git.cmd'),
    path.win32.join('C:\\Git\\bin', 'git.exe'),
    path.win32.join('.', 'git.exe'),
    path.posix.join('.', 'git'),
  ]);
  const statImpl = (file) => {
    if (!files.has(file)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return { isFile: () => true };
  };
  assert.equal(resolveGitBinary({ platform: 'linux', env: { PATH: '.:bin:/usr/bin:/opt/git/bin' }, statImpl }), path.posix.join('/opt/git/bin', 'git'));
  assert.equal(resolveGitBinary({ platform: 'win32', env: { Path: '.;git;C:\\Git\\cmd;"C:\\Git\\bin"' }, statImpl }), path.win32.join('C:\\Git\\bin', 'git.exe'));
  assert.equal(resolveGitBinary({ platform: 'linux', env: { PATH: '.:bin' }, statImpl }), null);
  assert.equal(resolveGitBinary({ platform: 'linux', env: {}, statImpl }), null);
});

test('readPartialCloneConfig: keys without case, every boolean spelling', () => {
  assert.deepEqual(readPartialCloneConfig(''), { partialClone: false, promisor: false, unreadable: false });
  assert.equal(readPartialCloneConfig('extensions.partialclone origin\n').partialClone, true);
  assert.equal(readPartialCloneConfig('Extensions.PartialClone origin\n').partialClone, true);
  for (const value of ['', ' true', ' TRUE', ' yes', ' on', ' 1', ' 2', ' -1', ' 1k', ' maybe']) {
    assert.equal(readPartialCloneConfig(`remote.evil.promisor${value}\n`).promisor, true, `value ${JSON.stringify(value)}`);
    assert.equal(readPartialCloneConfig(`Remote.Evil.Promisor${value}\n`).promisor, true, `upper ${JSON.stringify(value)}`);
  }
  for (const value of [' false', ' no', ' off', ' 0', ' ']) {
    assert.equal(readPartialCloneConfig(`remote.evil.promisor${value}\n`).promisor, false, `value ${JSON.stringify(value)}`);
  }
  assert.equal(readPartialCloneConfig('something.else x\n').unreadable, true);
  assert.equal(readPartialCloneConfig('remote.a.promisor false\nremote.b.prom', { complete: false }).unreadable, true);
  assert.deepEqual(readRemoteUrls('remote.origin.url https://example.com/a\nremote.my.fork.url /home/dev/b\nremote.cut.url ht', { complete: false }),
    [{ name: 'origin', url: 'https://example.com/a' }, { name: 'my.fork', url: '/home/dev/b' }]);
});

test('evidence wording: the limit sentence, the target, a line per pending reason', () => {
  assert.equal(COMMIT_CHECK_LIMIT, "The check reads only the verifier's checkout as it was last fetched, so it does not prove that the remote holds the commit.");
  assert.equal(commitCheckEvidence({ result: 'ok', remote: 'origin', ref: 'refs/remotes/origin/main' }),
    "on origin/main as the verifier's checkout last fetched it");
  assert.equal(commitCheckEvidence({ result: 'not_on_target', remote: 'origin', ref: 'refs/remotes/origin/main' }),
    "not on origin/main as the verifier's checkout last fetched it");
  assert.equal(commitCheckEvidence({ result: 'missing' }), "not found in the verifier's checkout");
  const lines = new Set();
  for (const reason of COMMIT_CHECK_PENDING_REASONS) {
    const line = commitCheckEvidence({ result: 'pending', reason });
    assert.match(line, /^not checked yet: /, reason);
    lines.add(line);
  }
  assert.equal(lines.size, COMMIT_CHECK_PENDING_REASONS.length);
  assert.equal(commitCheckEvidence({ result: 'pending', reason: 'git_too_old' }), 'not checked yet: git is too old (2.32.0 or later is needed)');
});

// --- outcomes, real git -----------------------------------------------------

test('ok for a pushed commit; not_on_target for one only on local main', async () => {
  const project = makeProject('outcomes');
  const ok = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
  assert.equal(ok.result, 'ok');
  assert.equal(ok.remote, 'origin');
  assert.equal(ok.ref, 'refs/remotes/origin/main');
  assert.equal(ok.objectFormat, 'sha1');
  assert.equal(ok.gitVersion, REAL_GIT.text);
  assert.ok(!Number.isNaN(Date.parse(ok.checkedAt)));
  assert.equal((await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.first })).result, 'ok');
  assert.equal((await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed.toUpperCase() })).result, 'ok');
  const local = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.local });
  assert.equal(local.result, 'not_on_target');
  assert.equal(local.remote, 'origin');
  // The URL may be spelled another way.
  const spelled = await realChecker.checkCommit({ cwd: project.work, repo: { url: `${fileUrl(project.bare)}/`, branch: 'main' }, commit: project.pushed });
  assert.equal(spelled.result, 'ok');
});

test('missing; a tree id, a short id and a 40-hex id in a sha256 repo are refused', async () => {
  const project = makeProject('validation');
  const missing = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: ABSENT_COMMIT });
  assert.equal(missing.result, 'missing');
  const tree = git(project.work, 'rev-parse', 'HEAD^{tree}');
  await assert.rejects(realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: tree }),
    (error) => error instanceof CommitCheckInputError && error.code === 'not_a_commit' && error.message === 'pass the full commit id');
  for (const commitId of [project.pushed.slice(0, 12), `${project.pushed}0`, 'g'.repeat(40), ` ${project.pushed}`, '', null]) {
    await assert.rejects(realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: commitId }),
      { code: 'invalid_commit', message: 'pass the full commit id' }, String(commitId));
  }
  const sha256 = scratch('sha256');
  git(sha256, 'init', '-q', '--object-format=sha256', '.');
  const long = commit(sha256, 'sha256: one');
  assert.equal(long.length, 64);
  await assert.rejects(realChecker.checkCommit({ cwd: sha256, repo: { url: 'https://example.com/org/demo', branch: 'main' }, commit: long.slice(0, 40) }),
    { code: 'invalid_commit' });
  const sha256Result = await realChecker.checkCommit({ cwd: sha256, repo: { url: 'https://example.com/org/demo', branch: 'main' }, commit: long });
  assert.equal(sha256Result.result, 'pending');
  assert.equal(sha256Result.reason, 'remote_mismatch');
  assert.equal(sha256Result.objectFormat, 'sha256');
});

test('remote_mismatch and ref_missing', async () => {
  const project = makeProject('remote');
  const mismatch = await realChecker.checkCommit({ cwd: project.work, repo: { url: 'https://example.com/org/other.git', branch: 'main' }, commit: project.pushed });
  assert.deepEqual([mismatch.result, mismatch.reason], ['pending', 'remote_mismatch']);
  const refMissing = await realChecker.checkCommit({ cwd: project.work, repo: { url: project.bare, branch: 'release' }, commit: project.pushed });
  assert.deepEqual([refMissing.result, refMissing.reason, refMissing.ref], ['pending', 'ref_missing', 'refs/remotes/origin/release']);
});

test('refProof: not_on_target only for a commit provably off the fetched remote-tracking ref; nothing else drifts', async () => {
  const project = makeProject('ref-proof');
  const check = (extra = {}) => realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed, refProof: true, ...extra });
  assert.equal((await check()).result, 'ok');
  const proven = await check({ commit: project.local });
  assert.deepEqual([proven.result, proven.ref], ['not_on_target', 'refs/remotes/origin/main']);
  // An object this checkout no longer has proves nothing (a re-clone, a prune).
  const gone = await check({ commit: ABSENT_COMMIT });
  assert.deepEqual([gone.result, gone.reason], ['pending', 'commit_gone']);
  // A detached HEAD at another commit: the tracking ref still answers.
  git(project.work, 'checkout', '-q', '--detach', project.first);
  assert.equal((await check()).result, 'ok');
  assert.equal((await check({ commit: project.local })).result, 'not_on_target');
  // The same without the tracking ref: nothing is proven.
  git(project.work, 'update-ref', '-d', 'refs/remotes/origin/main');
  for (const commitId of [project.pushed, project.local]) {
    const result = await check({ commit: commitId });
    assert.deepEqual([result.result, result.reason], ['pending', 'ref_missing'], commitId);
  }
  // A symbolic remote-tracking ref (a remote's HEAD, or one pointing at
  // another branch) proves nothing either.
  git(project.work, 'update-ref', 'refs/remotes/origin/main', project.pushed);
  git(project.work, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(project.work, 'symbolic-ref', 'refs/remotes/origin/trunk', 'refs/remotes/origin/main');
  for (const branch of ['HEAD', 'trunk']) {
    const result = await check({ commit: project.local, repo: { ...project.repo, branch } });
    assert.deepEqual([result.result, result.reason, result.ref], ['pending', 'ref_symbolic', `refs/remotes/origin/${branch}`], branch);
  }
  assert.equal((await check({ commit: project.local })).result, 'not_on_target', 'the branch itself still proves');
  // A deleted checkout.
  fs.rmSync(project.work, { recursive: true, force: true });
  const deleted = await check({ commit: project.local });
  assert.deepEqual([deleted.result, deleted.reason], ['pending', 'no_checkout']);
});

// --- a failed check's refusal words -----------------------------------------

test('missing and not_on_target carry the tip of the ref read and its commit time; ok, pending and refProof do not', async () => {
  const project = makeProject('ref-tip');
  const tipAt = new Date(Number(git(project.work, 'log', '-1', '--format=%ct', project.pushed)) * 1000).toISOString();
  const tip = { commit: project.pushed, committedAt: tipAt };
  const local = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.local });
  assert.deepEqual([local.result, local.ref, local.refTip], ['not_on_target', 'refs/remotes/origin/main', tip]);
  const missing = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: ABSENT_COMMIT });
  assert.deepEqual([missing.result, missing.refTip], ['missing', tip]);
  const ok = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
  assert.deepEqual([ok.result, 'refTip' in ok], ['ok', false]);
  const proven = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.local, refProof: true });
  assert.deepEqual([proven.result, 'refTip' in proven], ['not_on_target', false]);
  const pending = await realChecker.checkCommit({ cwd: project.work, repo: { url: project.bare, branch: 'release' }, commit: project.pushed });
  assert.deepEqual([pending.result, 'refTip' in pending], ['pending', false]);
  // The words name the checkout read, that tip and its age, and the fetch.
  const hint = commitCheckRefusalHint({ checkout: project.work, check: local });
  assert.ok(hint.includes(`The check read the checkout ${JSON.stringify(project.work)} on this relay: its origin/main is at ${project.pushed.slice(0, 12)}, committed ${tipAt}`), hint);
  assert.match(hint, /run git -C \S+ fetch origin main and book again\.$/);
});

test('a tip read that fails, hangs or is not understood leaves the result as it was, without the tip', async () => {
  const cwd = scratch('tip');
  const plain = await fakeChecker('all-clean').checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  // The line of exactly that ref counts, never one below it.
  assert.deepEqual([plain.result, plain.ref, plain.refTip], ['not_on_target', 'refs/remotes/backup/main', { commit: 'd'.repeat(40), committedAt: '2025-12-01T09:00:00.000Z' }]);
  for (const mode of ['tip-fail', 'tip-hang']) {
    const started = Date.now();
    const result = await fakeChecker(mode, { timeoutMs: 1500 }).checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
    assert.deepEqual([result.result, result.reason, result.remote, result.ref, 'refTip' in result], ['not_on_target', undefined, 'backup', 'refs/remotes/backup/main', false], mode);
    assert.ok(Date.now() - started < 8000, mode);
  }
});

test('readRefTip and the refusal words: the exact ref, its age, a quoted path; nothing for other results', () => {
  const ref = 'refs/remotes/origin/main';
  const hex = 'd'.repeat(40);
  assert.deepEqual(readRefTip(`${ref}/x ${'e'.repeat(40)} 1\n${ref} ${hex} 1764579600\n`, ref), { commit: hex, committedAt: '2025-12-01T09:00:00.000Z' });
  assert.equal(readRefTip(`${ref}/x ${hex} 1\n`, ref), null);
  assert.equal(readRefTip(`${ref} ${hex} \n`, ref), null, 'no commit time (a tag object)');
  assert.equal(readRefTip('', ref), null);

  const check = { result: 'not_on_target', remote: 'origin', ref, checkedAt: '2026-01-10T09:00:00.000Z', refTip: { commit: hex, committedAt: '2025-12-01T09:00:00.000Z' } };
  // The quoting is the platform's (passed in), so every assert reads the same on a Linux and a Windows host.
  const posix = 'linux';
  assert.equal(commitCheckRefusalHint({ checkout: '/home/dev/src/demo', check, platform: posix }),
    'The check read the checkout "/home/dev/src/demo" on this relay: its origin/main is at dddddddddddd, committed 2025-12-01T09:00:00.000Z (40 days before the check). '
    + "A booker's working directory is to be a freshly fetched checkout of the project's repository: if the commit is on main there, run git -C /home/dev/src/demo fetch origin main and book again.");
  const fresh = { ...check, checkedAt: '2025-12-01T14:30:00.000Z' };
  assert.match(commitCheckRefusalHint({ checkout: '/home/dev/src/demo', check: fresh, platform: posix }), /\(5 hours before the check\)/);
  assert.match(commitCheckRefusalHint({ checkout: '/home/dev/src/demo', check: { ...check, checkedAt: '2025-12-01T09:10:00.000Z' }, platform: posix }), /\(under an hour before the check\)/);
  const { refTip: _tip, ...untipped } = check;
  const missing = commitCheckRefusalHint({ checkout: "/home/dev/my demo's", check: { ...untipped, result: 'missing' }, platform: posix });
  assert.match(missing, /^The check read the checkout "\/home\/dev\/my demo's" on this relay: the tip of its origin\/main could not be read\. /);
  assert.ok(missing.includes(`run git -C '/home/dev/my demo'\\''s' fetch origin main and book again.`), missing);
  // The same path on win32: double quotes, the ' inside them as it is.
  const missingWindows = commitCheckRefusalHint({ checkout: "/home/dev/my demo's", check: { ...untipped, result: 'missing' }, platform: 'win32' });
  assert.match(missingWindows, /^The check read the checkout "\/home\/dev\/my demo's" on this relay: the tip of its origin\/main could not be read\. /);
  assert.ok(missingWindows.includes(`run git -C "/home/dev/my demo's" fetch origin main and book again.`), missingWindows);
  assert.ok(commitCheckRefusalHint({ checkout: 'C:\\dev\\my demo', check, platform: 'win32' }).includes('run git -C "C:\\dev\\my demo" fetch origin main'));
  assert.ok(commitCheckRefusalHint({ checkout: 'C:\\dev\\say "hi"', check, platform: 'win32' }).includes('run git -C "C:\\dev\\say ""hi""" fetch origin main'));
  // The path in the sentence is quoted and escaped (JSON), as the agent reads it.
  assert.ok(commitCheckRefusalHint({ checkout: 'C:\\dev\\say "hi"', check, platform: 'win32' }).startsWith(`The check read the checkout ${JSON.stringify('C:\\dev\\say "hi"')} on this relay: `));
  // cmd expands %NAME% inside double quotes too: each % stands outside them, caret-escaped, so the line pastes into cmd as it is.
  assert.ok(commitCheckRefusalHint({ checkout: 'C:\\dev\\100%PATH%', check, platform: 'win32' }).includes('run git -C "C:\\dev\\100"^%"PATH"^%"" fetch origin main'));
  assert.ok(commitCheckRefusalHint({ checkout: '/home/dev/100%', check, platform: posix }).includes("run git -C '/home/dev/100%' fetch origin main"));
  // A path with a control character (a line break) gets no words at all.
  assert.equal(commitCheckRefusalHint({ checkout: '/home/dev/a\nb', check, platform: posix }), '');
  // A remote or branch name with shell characters is quoted too: the words are text, never run.
  const odd = { ...check, remote: 'a;b', ref: 'refs/remotes/a;b/x$y' };
  assert.ok(commitCheckRefusalHint({ checkout: '/home/dev/src/demo', check: odd, platform: posix }).endsWith("fetch 'a;b' 'x$y' and book again."));
  assert.ok(commitCheckRefusalHint({ checkout: 'C:\\dev\\demo', check: odd, platform: 'win32' }).endsWith('fetch "a;b" "x$y" and book again.'));
  for (const other of [{ ...check, result: 'ok' }, { ...check, result: 'pending', reason: 'ref_missing' }, { ...check, remote: undefined }, { ...check, ref: 'refs/remotes/other/main' }]) {
    assert.equal(commitCheckRefusalHint({ checkout: '/home/dev/src/demo', check: other, platform: posix }), '', JSON.stringify(other));
  }
  assert.equal(commitCheckRefusalHint({ checkout: '', check, platform: posix }), '');
  assert.equal(withRefusalHint('the commit check failed: not on origin/main', 'Fetch.'), 'the commit check failed: not on origin/main. Fetch.');
  assert.equal(withRefusalHint('Refused.', 'Fetch.'), 'Refused. Fetch.');
  assert.equal(withRefusalHint('Refused.', ''), 'Refused.');
});

test('a remote list past 64 KiB is pending remote_mismatch, never an answer from part of it', async () => {
  const project = makeProject('many-remotes');
  const config = path.join(project.work, '.git', 'config');
  git(project.work, 'config', '--unset', 'remote.origin.url');
  git(project.work, 'update-ref', 'refs/remotes/early/main', project.first);
  git(project.work, 'update-ref', 'refs/remotes/late/main', project.pushed);
  const base = fs.readFileSync(config, 'utf8');
  // `early` (an older tip) comes first in the file, `late` (holding the commit) last.
  const write = (fillers) => fs.writeFileSync(config, [
    base,
    `[remote "early"]\n\turl = ${forward(project.bare)}\n`,
    ...Array.from({ length: fillers }, (_, index) => `[remote "filler${index}"]\n\turl = https://example.com/org/filler-repository-number-${index}.git\n`),
    `[remote "late"]\n\turl = ${forward(project.bare)}\n`,
  ].join(''));
  write(0);
  const few = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
  assert.deepEqual([few.result, few.remote], ['ok', 'late']);
  write(1200); // about 90 KiB of `remote.<name>.url <url>` lines
  for (const commitId of [project.pushed, project.local]) {
    const many = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: commitId });
    assert.deepEqual([many.result, many.reason, many.detail], ['pending', 'remote_mismatch', 'remote list too long']);
  }
});

test('a shallow clone: a commit beyond its depth is pending shallow', async () => {
  const project = makeProject('shallow');
  const shallow = path.join(project.dir, 'shallow');
  git(project.dir, 'clone', '-q', '--depth', '1', fileUrl(project.bare), shallow);
  const beyond = await realChecker.checkCommit({ cwd: shallow, repo: project.repo, commit: project.first });
  assert.deepEqual([beyond.result, beyond.reason], ['pending', 'shallow']);
  const tip = await realChecker.checkCommit({ cwd: shallow, repo: project.repo, commit: project.pushed });
  assert.equal(tip.result, 'ok');
});

test('a worktree checkout and a submodule', async () => {
  const project = makeProject('worktree');
  const worktree = path.join(project.dir, 'wt');
  git(project.work, 'worktree', 'add', '-q', '-b', 'side', worktree);
  assert.equal((await realChecker.checkCommit({ cwd: worktree, repo: project.repo, commit: project.pushed })).result, 'ok');

  const library = makeProject('library');
  git(project.work, 'submodule', 'add', '-q', library.bare, 'lib');
  const inside = path.join(project.work, 'lib');
  const asParent = await realChecker.checkCommit({ cwd: inside, repo: project.repo, commit: project.pushed });
  assert.deepEqual([asParent.result, asParent.reason], ['pending', 'remote_mismatch']);
  const asLibrary = await realChecker.checkCommit({ cwd: inside, repo: library.repo, commit: library.pushed });
  assert.equal(asLibrary.result, 'ok');
});

test('no_checkout and not_a_repo', async () => {
  const project = makeProject('dirs');
  const repo = project.repo;
  for (const cwd of [path.join(project.dir, 'nothing-here'), path.join(project.dir, 'work', '.git', 'HEAD'), 'relative/dir', '', undefined]) {
    const result = await realChecker.checkCommit({ cwd, repo, commit: project.pushed });
    assert.deepEqual([result.result, result.reason], ['pending', 'no_checkout'], String(cwd));
  }
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-check-plain-'));
  try {
    const result = await realChecker.checkCommit({ cwd: plain, repo, commit: project.pushed });
    assert.deepEqual([result.result, result.reason], ['pending', 'not_a_repo']);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

// --- hardening, real git ----------------------------------------------------

function addExtPromisor(work, marker, { partialClone }) {
  git(work, 'config', 'remote.evil.url', `ext::sh -c touch% ${forward(marker)}`);
  git(work, 'config', 'remote.evil.promisor', 'true');
  git(work, 'config', 'protocol.ext.allow', 'always');
  if (partialClone) {
    git(work, 'config', 'core.repositoryformatversion', '1');
    git(work, 'config', 'extensions.partialClone', 'evil');
  }
}

test('a partial clone with an ext:: promisor runs nothing: pending partial_clone', async () => {
  const project = makeProject('partial');
  const marker = markerIn(project.dir);
  addExtPromisor(project.work, marker, { partialClone: true });
  for (const commitId of [ABSENT_COMMIT, project.pushed]) {
    const result = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: commitId });
    assert.deepEqual([result.result, result.reason], ['pending', 'partial_clone']);
  }
  assert.equal(fs.existsSync(marker), false);
});

test('old git (through the version seam): a promisor remote gives pending partial_clone, nothing runs', async () => {
  const project = makeProject('old-git');
  const marker = markerIn(project.dir);
  addExtPromisor(project.work, marker, { partialClone: false });
  const oldGit = createCommitChecker({ gitVersion: 'git version 2.43.0' });
  for (const commitId of [ABSENT_COMMIT, project.pushed]) {
    const result = await oldGit.checkCommit({ cwd: project.work, repo: project.repo, commit: commitId });
    assert.deepEqual([result.result, result.reason, result.gitVersion], ['pending', 'partial_clone', '2.43.0']);
  }
  // `promisor = off` is no promisor: the check runs.
  git(project.work, 'config', 'remote.evil.promisor', 'off');
  assert.equal((await oldGit.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed })).result, 'ok');
  assert.equal(fs.existsSync(marker), false);
});

// Some distributions backport GIT_NO_LAZY_FETCH to 2.43: there this shows the result, not the gate stopping a fetch.
test('real git below 2.44: a promisor remote gives pending partial_clone, nothing runs', { skip: REAL_GIT_HAS_NO_LAZY_FETCH && `git ${REAL_GIT.text} has GIT_NO_LAZY_FETCH` }, async () => {
  const project = makeProject('real-old-git');
  const marker = markerIn(project.dir);
  addExtPromisor(project.work, marker, { partialClone: false });
  for (const commitId of [ABSENT_COMMIT, project.pushed]) {
    const result = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: commitId });
    assert.deepEqual([result.result, result.reason], ['pending', 'partial_clone']);
  }
  assert.equal(fs.existsSync(marker), false);
});

test('real git 2.44 or later: a promisor remote does not fetch, a missing commit is missing', { skip: !REAL_GIT_HAS_NO_LAZY_FETCH && `git ${REAL_GIT.text} has no GIT_NO_LAZY_FETCH` }, async () => {
  const project = makeProject('real-new-git');
  const marker = markerIn(project.dir);
  addExtPromisor(project.work, marker, { partialClone: false });
  const result = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: ABSENT_COMMIT });
  assert.equal(result.result, 'missing');
  assert.equal(fs.existsSync(marker), false);
});

test('a replace ref is ignored: the foreign commit is not_on_target', async () => {
  const project = makeProject('replace');
  const foreign = git(project.work, 'commit-tree', 'HEAD^{tree}', '-m', 'replace: foreign');
  // A replacement for the target's tip whose parent is the foreign commit.
  git(project.work, 'replace', '--graft', project.pushed, foreign);
  // Plain git honours the replace ref: the fixture would pass without the check's environment.
  assert.equal(gitStatus(project.work, 'merge-base', '--is-ancestor', foreign, 'refs/remotes/origin/main').status, 0);
  const result = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: foreign });
  assert.equal(result.result, 'not_on_target');
});

test('a legacy grafts file is ignored: the foreign commit is not_on_target', async () => {
  const project = makeProject('grafts');
  const foreign = git(project.work, 'commit-tree', 'HEAD^{tree}', '-m', 'grafts: foreign');
  // The target's tip gets the foreign commit as its parent.
  fs.writeFileSync(path.join(project.work, '.git', 'info', 'grafts'), `${project.pushed} ${foreign}\n`);
  // Plain git honours the grafts file: the fixture would pass without the check's environment.
  assert.equal(gitStatus(project.work, 'merge-base', '--is-ancestor', foreign, 'refs/remotes/origin/main').status, 0);
  const result = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: foreign });
  assert.equal(result.result, 'not_on_target');
  assert.equal((await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed })).result, 'ok');
});

test('a repo-local fsmonitor and a hooks dir run nothing', async () => {
  const project = makeProject('hooks');
  const marker = markerIn(project.dir);
  const script = path.join(project.dir, 'hook.sh');
  fs.writeFileSync(script, `#!/bin/sh\ntouch "${forward(marker)}"\n`, { mode: 0o755 });
  const hooks = path.join(project.dir, 'hooks');
  fs.mkdirSync(hooks);
  for (const name of ['pre-commit', 'post-checkout', 'post-index-change', 'reference-transaction', 'fsmonitor-watchman', 'pre-auto-gc', 'post-rewrite']) {
    fs.copyFileSync(script, path.join(hooks, name));
    fs.chmodSync(path.join(hooks, name), 0o755);
  }
  git(project.work, 'config', 'core.fsmonitor', forward(script));
  git(project.work, 'config', 'core.hooksPath', forward(hooks));
  for (const commitId of [project.pushed, project.local, ABSENT_COMMIT]) {
    await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: commitId });
  }
  assert.equal((await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed })).result, 'ok');
  assert.equal(fs.existsSync(marker), false);
});

test('GIT_DIR, GIT_CONFIG_PARAMETERS and the like in the relay environment are not used', async () => {
  const project = makeProject('env');
  const other = makeProject('env-other');
  const marker = markerIn(project.dir);
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
    'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SSH_COMMAND'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    GIT_DIR: path.join(other.work, '.git'),
    GIT_WORK_TREE: other.work,
    GIT_CONFIG_PARAMETERS: "'extensions.partialclone'='evil'",
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.sshCommand',
    GIT_CONFIG_VALUE_0: `touch ${forward(marker)}`,
    GIT_NAMESPACE: 'elsewhere',
    GIT_OBJECT_DIRECTORY: path.join(other.work, '.git', 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(other.work, '.git', 'objects'),
    GIT_SSH_COMMAND: `touch ${forward(marker)}`,
  });
  try {
    const checker = createCommitChecker();
    const result = await checker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
    assert.equal(result.result, 'ok');
    const foreign = await checker.checkCommit({ cwd: project.work, repo: project.repo, commit: other.pushed });
    assert.equal(foreign.result, 'missing');
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
  assert.equal(fs.existsSync(marker), false);
});

test('branches like --output=x, a..b and main@{1} are refused before git runs', async () => {
  const project = makeProject('branches');
  const { checker, entries } = fakeChecker('record');
  for (const branch of ['--output=x', 'a..b', 'main@{1}', '-b', 'main\u0000', 'a b']) {
    await assert.rejects(realChecker.checkCommit({ cwd: project.work, repo: { url: project.bare, branch }, commit: project.pushed }), { code: 'invalid_branch' }, branch);
    await assert.rejects(checker.checkCommit({ cwd: project.work, repo: { url: project.bare, branch }, commit: project.pushed }), { code: 'invalid_branch' });
  }
  assert.deepEqual(entries(), []);
  assert.equal(fs.existsSync(path.join(project.work, 'x')), false);
  assert.equal(fs.existsSync(path.join(process.cwd(), 'x')), false);
  await assert.rejects(realChecker.checkCommit({ cwd: project.work, repo: { url: '', branch: 'main' }, commit: project.pushed }), { code: 'invalid_repo' });
});

test('an includes file setting core.sshCommand and an alternates file run nothing', async () => {
  const project = makeProject('includes');
  const other = makeProject('includes-other');
  const marker = markerIn(project.dir);
  const include = path.join(project.dir, 'extra.config');
  fs.writeFileSync(include, `[core]\n\tsshCommand = touch ${forward(marker)}\n[protocol "ext"]\n\tallow = always\n`);
  git(project.work, 'config', 'include.path', forward(include));
  fs.writeFileSync(path.join(project.work, '.git', 'objects', 'info', 'alternates'), `${forward(path.join(other.work, '.git', 'objects'))}\n`);
  const result = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
  assert.equal(result.result, 'ok');
  // Alternates only change which objects are read (the accepted limit): the other repo's commit now exists.
  const borrowed = await realChecker.checkCommit({ cwd: project.work, repo: project.repo, commit: other.pushed });
  assert.equal(borrowed.result, 'not_on_target');
  assert.equal(fs.existsSync(marker), false);
});

test('a .git file pointing at a repository elsewhere runs nothing of its config', async () => {
  const target = makeProject('pointer-target');
  const marker = markerIn(target.dir);
  const script = path.join(target.dir, 'hook.sh');
  fs.writeFileSync(script, `#!/bin/sh\ntouch "${forward(marker)}"\n`, { mode: 0o755 });
  const include = path.join(target.dir, 'extra.config');
  fs.writeFileSync(include, `[core]\n\tsshCommand = touch ${forward(marker)}\n`);
  git(target.work, 'config', 'core.fsmonitor', forward(script));
  git(target.work, 'config', 'core.hooksPath', forward(target.dir));
  git(target.work, 'config', 'include.path', forward(include));
  const pointer = scratch('pointer');
  fs.writeFileSync(path.join(pointer, '.git'), `gitdir: ${forward(path.join(target.work, '.git'))}\n`);
  for (const [commitId, expected] of [[target.pushed, 'ok'], [target.local, 'not_on_target'], [ABSENT_COMMIT, 'missing']]) {
    const result = await realChecker.checkCommit({ cwd: pointer, repo: target.repo, commit: commitId });
    assert.equal(result.result, expected, commitId);
  }
  assert.equal(fs.existsSync(marker), false);
});

test('a git.exe or git.cmd planted in the checkout never runs', { skip: !IS_WINDOWS && 'Windows looks in the current directory for programs' }, async () => {
  const project = makeProject('planted');
  const marker = markerIn(project.dir);
  fs.writeFileSync(path.join(project.work, 'git.cmd'), `@echo planted> "${marker}"\r\n`);
  fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), path.join(project.work, 'git.exe'));
  fs.writeFileSync(path.join(project.work, 'git.bat'), `@echo planted> "${marker}"\r\n`);
  const checker = createCommitChecker();
  assert.ok(path.isAbsolute(checker.gitBinary()));
  assert.notEqual(path.dirname(checker.gitBinary()).toLowerCase(), project.work.toLowerCase());
  const result = await checker.checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
  assert.equal(result.result, 'ok');
  assert.equal(fs.existsSync(marker), false);
});

test('a gitFile that is a .cmd, a .bat or not absolute is refused: git_unavailable', async () => {
  const project = makeProject('gitfile');
  for (const gitFile of [path.join(project.dir, 'git.cmd'), path.join(project.dir, 'git.BAT'), 'git']) {
    const result = await createCommitChecker({ gitFile }).checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
    assert.deepEqual([result.result, result.reason], ['pending', 'git_unavailable'], gitFile);
  }
  const absent = await createCommitChecker({ gitFile: path.join(project.dir, 'no-such-git') }).checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
  assert.deepEqual([absent.result, absent.reason], ['pending', 'git_unavailable']);
  const noPath = await createCommitChecker({ env: { PATH: '' } }).checkCommit({ cwd: project.work, repo: project.repo, commit: project.pushed });
  assert.deepEqual([noPath.result, noPath.reason], ['pending', 'git_unavailable']);
});

// --- fake git: failures, limits, what runs ---------------------------------

test('what runs: allowlisted argv, the scratch environment, no cwd; several remotes in name order', async () => {
  const cwd = scratch('record');
  const { checker, entries } = fakeChecker('record');
  const result = await checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  // backup (scp form) sorts first and says not an ancestor; origin says ok; -bad is skipped.
  assert.deepEqual([result.result, result.remote, result.ref, result.gitVersion], ['ok', 'origin', 'refs/remotes/origin/main', '2.50.0']);
  const runs = entries().filter((entry) => entry.phase === 'start');
  assert.deepEqual(runs.map((entry) => entry.cmd), [
    '--version', 'rev-parse --show-toplevel', 'rev-parse --show-object-format', 'config --get-regexp', 'config --get-regexp',
    'cat-file -t', 'merge-base --is-ancestor', 'merge-base --is-ancestor',
  ]);
  assert.deepEqual(runs.at(-2).args.at(-1), 'refs/remotes/backup/main');
  assert.deepEqual(runs.at(-1).args.at(-1), 'refs/remotes/origin/main');
  for (const run of runs) {
    const cwdArg = run.args.includes('-C') ? cwd : null;
    assert.deepEqual(run.args, buildGitArgs(cwdArg, run.args.slice(cwdArg ? 9 : 0)));
    assert.notEqual(path.resolve(run.cwd), path.resolve(cwd), 'git never starts in the checkout');
    const gitKeys = run.env.filter((name) => /^GIT_/i.test(name)).sort();
    assert.deepEqual(gitKeys, [...OWN_GIT_ENV].sort());
    // Windows' process creation adds a few system variables (SYSTEMDRIVE, TEMP, ...) of its own.
    const allowed = new Set(['PATH', 'HOME', 'SYSTEMROOT', ...OWN_GIT_ENV]);
    const extra = run.env.filter((name) => !allowed.has(name.toUpperCase()));
    if (!IS_WINDOWS) assert.deepEqual(extra, []);
    assert.ok(!run.env.some((name) => ['NODE_OPTIONS', 'LD_PRELOAD', 'GIT_DIR'].includes(name.toUpperCase())));
  }
  // The version is read once per checker.
  await checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  assert.equal(entries().filter((entry) => entry.cmd === '--version').length, 1);
});

test('several matching remotes: not_on_target only when every one answered cleanly', async () => {
  const cwd = scratch('several');
  let detail;
  const check = async (mode) => {
    const result = await fakeChecker(mode).checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
    detail = result.detail;
    return [result.result, result.reason, result.remote, result.ref];
  };
  // backup: not an ancestor; origin: exit 1 too.
  assert.deepEqual(await check('all-clean'), ['not_on_target', undefined, 'backup', 'refs/remotes/backup/main']);
  // backup: not an ancestor; origin: an unexpected exit, after git's hint lines.
  assert.deepEqual(await check('unclean'), ['pending', 'git_unavailable', 'origin', 'refs/remotes/origin/main']);
  assert.equal(detail, 'error: something unexpected');
  // backup: not an ancestor; origin: no such ref.
  assert.deepEqual(await check('none-ok'), ['pending', 'ref_missing', 'origin', 'refs/remotes/origin/main']);
  // backup: an unexpected exit; origin: ok. ok from any remote counts.
  assert.deepEqual(await check('unclean-then-ok'), ['ok', undefined, 'origin', 'refs/remotes/origin/main']);
});

test('unknown git failures fail closed: pending with the first line of what git said', async () => {
  const cwd = scratch('weird');
  const weird = await fakeChecker('weird128').checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  assert.deepEqual([weird.result, weird.reason], ['pending', 'git_unavailable']);
  assert.equal(weird.detail, 'fatal: unable to read <path> Input/output error');
  const exit2 = await fakeChecker('exit2').checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  assert.deepEqual([exit2.result, exit2.reason, exit2.detail], ['pending', 'git_unavailable', 'error: something unexpected']);
  const dubious = await fakeChecker('dubious').checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  assert.deepEqual([dubious.result, dubious.reason], ['pending', 'dubious_ownership']);
  assert.match(dubious.detail, /^fatal: detected dubious ownership in repository at/);
  const tooOld = fakeChecker('record', { gitVersion: 'git version 2.31.9' });
  const old = await tooOld.checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  assert.deepEqual([old.result, old.reason, old.gitVersion], ['pending', 'git_too_old', '2.31.9']);
  assert.deepEqual(tooOld.entries(), []);
});

test('output past 64 KiB is cut off and fails closed: a flooded promisor read is pending partial_clone', async () => {
  const cwd = scratch('flood');
  const { checker, entries } = fakeChecker('flood', { gitVersion: 'git version 2.50.0', timeoutMs: 8000 });
  const started = Date.now();
  const result = await checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  assert.deepEqual([result.result, result.reason], ['pending', 'partial_clone']);
  assert.ok(Date.now() - started < 6000, 'ended at the cap, not at the time limit');
  const flood = entries().filter((entry) => entry.phase === 'start' && entry.args.some((arg) => arg.includes('promisor')));
  assert.equal(await waitGone(flood.map((entry) => entry.pid)), true);
});

test('timeout: pending timeout, and the whole process tree is gone', async () => {
  const cwd = scratch('hang');
  const { checker, entries } = fakeChecker('hang', { timeoutMs: 1500 });
  const started = Date.now();
  const result = await checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A });
  assert.deepEqual([result.result, result.reason], ['pending', 'timeout']);
  assert.ok(Date.now() - started < 8000);
  let pids = [];
  for (let tries = 0; tries < 50 && pids.length < 2; tries += 1) {
    const hang = entries().filter((entry) => entry.cmd === 'rev-parse --show-toplevel');
    pids = [...new Set([...hang.map((entry) => entry.pid), ...hang.map((entry) => entry.grandchild).filter(Boolean)])];
    if (pids.length < 2) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(pids.length, 2, 'the fake git and its child');
  assert.equal(await waitGone(pids), true, `still running: ${pids.filter(isAlive).join(', ')}`);
});

test('an aborted check rejects and ends its git', async () => {
  const cwd = scratch('abort');
  const { checker, entries } = fakeChecker('hang', { timeoutMs: 30_000 });
  const controller = new AbortController();
  const pending = checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A, signal: controller.signal });
  for (let tries = 0; tries < 100 && !entries().some((entry) => entry.grandchild); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const pids = entries().filter((entry) => entry.cmd === 'rev-parse --show-toplevel').flatMap((entry) => [entry.pid, entry.grandchild]).filter(Boolean);
  assert.equal(await waitGone([...new Set(pids)]), true);
  assert.equal(checker.running, 0);
});

test('at most 2 checks run at a time; the rest queue', async () => {
  const cwd = scratch('limit');
  const { checker, entries } = fakeChecker('slow', { gitVersion: 'git version 2.50.0' });
  const results = await Promise.all(Array.from({ length: 5 }, () => checker.checkCommit({ cwd, repo: FAKE_REPO, commit: HEX_A })));
  assert.deepEqual(results.map((result) => result.reason), Array(5).fill('remote_mismatch'));
  const events = entries()
    .filter((entry) => entry.cmd === 'rev-parse --show-toplevel')
    .map((entry) => ({ t: entry.t, delta: entry.phase === 'start' ? 1 : -1 }))
    .sort((left, right) => left.t - right.t || left.delta - right.delta);
  assert.equal(events.filter((event) => event.delta === 1).length, 5);
  let running = 0;
  let peak = 0;
  for (const event of events) {
    running += event.delta;
    peak = Math.max(peak, running);
  }
  assert.equal(peak, 2);
  assert.equal(checker.running, 0);
  assert.equal(checker.queued, 0);
});

// --- the repository hint's reads -----------------------------------------

test('buildGitArgs: the repo line reads are allowed with the hardening flags; nothing else of config or symbolic-ref', () => {
  const cwd = '/home/dev/repo';
  const prefix = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '-c', 'core.untrackedCache=false', '-C', cwd];
  for (const args of [['config', '--get', 'remote.origin.url'], ['symbolic-ref', '--short', 'HEAD']]) {
    assert.deepEqual(buildGitArgs(cwd, args), [...prefix, ...args]);
  }
  for (const args of [
    ['config', '--get', 'core.sshCommand'],
    ['config', '--get', 'remote.origin.url', '--show-origin'],
    ['config', 'remote.origin.url', 'https://example.com/x.git'],
    ['symbolic-ref', '--short', 'refs/heads/main'],
    ['symbolic-ref', 'HEAD', 'refs/heads/main'],
  ]) {
    assert.throws(() => buildGitArgs(cwd, args), { code: 'command_not_allowed' }, JSON.stringify(args));
  }
});

test('readRepoLine: origin and the current branch of a real checkout; detached gives a null branch; no repo gives a reason', async () => {
  const dir = scratch('repo-line');
  git(dir, 'init', '-q', '-b', 'feat/x');
  git(dir, 'remote', 'add', 'origin', 'https://user:fake-token@example.com/example-org/demo.git');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
  const checker = createCommitChecker();
  assert.deepEqual(await checker.readRepoLine(dir), { url: 'https://user:fake-token@example.com/example-org/demo.git', branch: 'feat/x' },
    'the raw line: the hint strips it');
  git(dir, 'checkout', '-q', '--detach');
  assert.deepEqual(await checker.readRepoLine(dir), { url: 'https://user:fake-token@example.com/example-org/demo.git', branch: null });
  git(dir, 'remote', 'remove', 'origin');
  assert.deepEqual(await checker.readRepoLine(dir), { url: null, branch: null });
  assert.equal((await checker.readRepoLine(scratch('not-a-repo'))).reason, 'not_a_repository');
});

test('readRepoLine runs only the hardened argv, with the hint\'s short timeout, and ends a hanging git', async () => {
  const cwd = scratch('repo-line-fake');
  const { checker, entries } = fakeChecker('origin', { gitVersion: 'git version 2.50.0' });
  assert.deepEqual(await checker.readRepoLine(cwd), { url: 'https://user:fake-token@example.com/example-org/demo.git', branch: 'feat/x' });
  const argv = entries().filter((entry) => entry.phase === 'start').map((entry) => entry.args);
  const prefix = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '-c', 'core.untrackedCache=false', '-C', cwd];
  assert.deepEqual(argv, [[...prefix, 'config', '--get', 'remote.origin.url'], [...prefix, 'symbolic-ref', '--short', 'HEAD']]);

  const hanging = fakeChecker('hang', { gitVersion: 'git version 2.50.0' });
  const started = Date.now();
  assert.equal((await hanging.checker.readRepoLine(cwd, { timeoutMs: 300 })).reason, 'timeout');
  assert.ok(Date.now() - started < 5000);
  assert.equal(hanging.checker.running, 0);
});

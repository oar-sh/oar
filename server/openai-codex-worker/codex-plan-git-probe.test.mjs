import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGitFilterProbe, gitWorktreeRead, planGitFilterRefusal } from './codex-plan-git-probe.mjs';
import { decideCodexServerRequest } from './codex-approvals.mjs';
import { CODEX_GIT_CONFIG_ENV } from '../openai-codex/codex-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;

// A repository under this test's own folder, with a home of its own, so the
// user's global git config (an LFS filter, say) plays no part.
function makeRepo(t, { filter = false, fsmonitor = false, external = false } = {}) {
  const root = fs.mkdtempSync(path.join(HERE, '.git-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  const env = { PATH: process.env.PATH || '', HOME: home, XDG_CONFIG_HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot || '', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, 'b.md'), 'two\n');
  // A program a repository's config could name: it leaves a marker when run.
  const marker = path.join(root, 'ran');
  const script = path.join(root, 'hook.sh');
  fs.writeFileSync(script, `#!/bin/sh\necho ran >> "${marker.replaceAll('\\', '/')}"\nexit 0\n`, { mode: 0o755 });
  const scriptPath = script.replaceAll('\\', '/');
  if (filter) {
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=x\n');
    git('config', 'filter.x.clean', `${scriptPath}`);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  if (fsmonitor) git('config', 'core.fsmonitor', scriptPath);
  if (external) git('config', 'diff.external', scriptPath);
  fs.writeFileSync(path.join(repo, 'b.md'), 'changed\n');
  fs.rmSync(marker, { force: true });
  return { repo, env, marker, git };
}

test('which git reads touch the working tree: status, diff without --cached, ls-files -m/-d/-o, grep, blame of a file', () => {
  for (const args of [['status'], ['diff'], ['diff', 'HEAD'], ['grep', '-n', 'x'], ['ls-files', '-m'], ['ls-files', '--others'], ['ls-files', '-cdo'], ['blame', 'f'], ['blame', '--', 'f']]) {
    assert.ok(gitWorktreeRead(args), args.join(' '));
  }
  for (const args of [['diff', '--cached'], ['diff', '--staged', 'HEAD'], ['grep', '--cached', 'x'], ['ls-files'], ['ls-files', '-s'], ['log'], ['show', 'HEAD'], ['blame', 'HEAD', 'f'], ['blame', 'HEAD', '--', 'f'], ['rev-parse', 'HEAD'], ['describe']]) {
    assert.equal(gitWorktreeRead(args), null, args.join(' '));
  }
  assert.deepEqual(gitWorktreeRead(['status', '--', 'a.txt']), { pathspecs: ['a.txt'] });
  assert.deepEqual(gitWorktreeRead(['status', '--']), { pathspecs: null });
  assert.deepEqual(gitWorktreeRead(['diff', 'a.txt']), { pathspecs: null }, 'without --, the whole tree');
});

test('blame: the value of -L is no operand, so a blame of a file with -L reads the working tree (the filter probe runs)', () => {
  for (const args of [
    ['blame', '--no-textconv', '-L', '1,5', 'f.txt'],
    ['blame', '--no-textconv', '-L', '1,5', '--', 'f.txt'],
    ['blame', '-wL', '1,5', 'f.txt'],
    ['blame', '-L', '/start/,+3', '--no-textconv', 'f.txt'],
  ]) {
    assert.ok(gitWorktreeRead(args), args.join(' '));
  }
  // A revision before the file is still an object read, -L or not.
  for (const args of [['blame', '--no-textconv', '-L', '1,5', 'HEAD', 'f.txt'], ['blame', '-L', '1,5', 'HEAD', '--', 'f.txt']]) {
    assert.equal(gitWorktreeRead(args), null, args.join(' '));
  }
  // Through the approvals: the probe is asked, and a filter declines.
  const git = (inner) => ({
    kind: 'command', threadId: 't', turnId: 'u', itemId: 'c', command: `/bin/bash -lc '${inner}'`, cwd: '/w', commandActions: [{ type: 'read', command: inner }],
  });
  for (const inner of ['git blame --no-textconv -L 1,5 f.txt', 'git blame --no-textconv -L 1,5 -- f.txt']) {
    let asked = 0;
    const context = { mode: 'plan', platform: 'linux', sandboxAvailable: true, gitFilterProbe: () => { asked += 1; return { filters: ['x'] }; } };
    const decided = decideCodexServerRequest('item/commandExecution/requestApproval', git(inner), context);
    assert.equal(asked, 1, inner);
    assert.equal(decided.allow, false, inner);
  }
});

test('a filter.x.clean in use declines git status and git diff, and allows git diff --cached and git log', { skip: !hasGit && 'no git' }, (t) => {
  const { repo, env, marker } = makeRepo(t, { filter: true });
  const probe = createGitFilterProbe({ env, homeDir: env.HOME });
  const refusal = (...args) => planGitFilterRefusal(['git', ...args], { cwd: repo, probe });
  for (const args of [['status'], ['diff', '--no-ext-diff', '--no-textconv'], ['ls-files', '-m'], ['grep', '-n', 'one'], ['status', '--', 'a.txt']]) {
    assert.match(refusal(...args), /^plan mode: this repository defines a git filter \(filter\.x\); use --cached or log\/show$/, args.join(' '));
  }
  for (const args of [['diff', '--cached', '--no-ext-diff', '--no-textconv'], ['log', '--no-ext-diff', '--no-textconv', '--oneline'], ['show', '--no-ext-diff', '--no-textconv', 'HEAD'], ['ls-files']]) {
    assert.equal(refusal(...args), '', args.join(' '));
  }
  // Only the paths named after `--`: b.md carries no filter.
  assert.equal(refusal('status', '--', 'b.md'), '');
  assert.equal(fs.existsSync(marker), false, 'the probe never runs the filter');
  // Through OAR's answer in a plan turn (the probe call in the plan branch).
  const request = (inner) => ({
    command: `/bin/bash -lc '${inner}'`, cwd: repo, commandActions: [{ type: 'read', command: inner }],
  });
  const plan = { mode: 'plan', platform: 'linux', sandboxAvailable: true, gitFilterProbe: probe };
  assert.deepEqual(decideCodexServerRequest('item/commandExecution/requestApproval', request('git status'), plan).result, { decision: 'decline' });
  assert.deepEqual(decideCodexServerRequest('item/commandExecution/requestApproval', request('git log --no-ext-diff --no-textconv --oneline'), plan).result, { decision: 'accept' });
  assert.deepEqual(decideCodexServerRequest('item/commandExecution/requestApproval', request('git diff --cached --no-ext-diff --no-textconv'), plan).result, { decision: 'accept' });
});

test('no filter: every git read is allowed', { skip: !hasGit && 'no git' }, (t) => {
  const { repo, env } = makeRepo(t);
  const probe = createGitFilterProbe({ env, homeDir: env.HOME });
  for (const args of [['status'], ['diff', '--no-ext-diff', '--no-textconv'], ['ls-files', '-m'], ['grep', '-n', 'one'], ['log']]) {
    assert.equal(planGitFilterRefusal(['git', ...args], { cwd: repo, probe }), '', args.join(' '));
  }
  // A folder git cannot work in, or no folder: the probe cannot tell, so the read is declined.
  assert.match(planGitFilterRefusal(['git', 'status'], { cwd: path.join(repo, 'missing'), probe: createGitFilterProbe({ env, homeDir: env.HOME }) }), /could not check/);
  assert.match(planGitFilterRefusal(['git', 'status'], { cwd: '', probe }), /could not check/);
});

test('the probe runs with the import overrides: a repository\'s fsmonitor program is never started by it', { skip: !hasGit && 'no git' }, (t) => {
  const { repo, env, marker, git } = makeRepo(t, { filter: true, fsmonitor: true });
  // Whether this git starts a core.fsmonitor program at all (it does from 2.36 on).
  try { git('status', '--porcelain'); } catch {}
  const starts = fs.existsSync(marker);
  fs.rmSync(marker, { force: true });
  const probe = createGitFilterProbe({ env, homeDir: env.HOME });
  assert.match(planGitFilterRefusal(['git', 'status'], { cwd: repo, probe }), /filter\.x/);
  assert.equal(fs.existsSync(marker), false, 'the probe started the fsmonitor program');
  if (!starts) t.diagnostic('this git does not start core.fsmonitor programs; the marker proves nothing more here');
});

test('the env block Codex sets keeps a repository\'s fsmonitor and diff.external programs from running', { skip: !hasGit && 'no git' }, (t) => {
  const { repo, env, marker } = makeRepo(t, { fsmonitor: true, external: true });
  const runs = (extra) => {
    fs.rmSync(marker, { force: true });
    for (const args of [['status', '--porcelain'], ['diff']]) {
      try { execFileSync('git', args, { cwd: repo, env: { ...env, ...extra }, stdio: 'ignore' }); } catch {}
    }
    return fs.existsSync(marker);
  };
  assert.equal(runs({}), true, 'without the block the repository\'s program runs (the test can bite)');
  assert.equal(runs({ ...CODEX_GIT_CONFIG_ENV }), false, 'with the block nothing the repository names runs');
});

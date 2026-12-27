import test from 'node:test';
import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';

import {
  batchHasFiles,
  evaluatePublicRefs,
  isPublicRemote,
  lockfileViolations,
  parseRefLines,
  runPrePush,
  scanIdentityHeaders,
  scanLogOutput,
  scanPushedCommits,
} from './pre-push.mjs';
import { buildAccountPatterns, buildDenylistPatterns, SECRET_PATTERNS } from './hygiene-patterns.mjs';
import { createSandbox, hasGit } from './git-test-helpers.mjs';

const ZERO = '0'.repeat(40);
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

// Synthetic private names, the same ones the suite guard pins its patterns on.
const PATTERNS = [...buildDenylistPatterns(['acme-internal', 'corp.example9']), ...SECRET_PATTERNS];

test('parseRefLines reads the four fields git feeds the hook', () => {
  const refs = parseRefLines(`refs/heads/dev/x ${A} refs/heads/dev/x ${ZERO}\n\n(delete) ${ZERO} refs/heads/old ${B}\n`);
  assert.equal(refs.length, 2);
  assert.deepEqual(refs[0], { localRef: 'refs/heads/dev/x', localSha: A, remoteRef: 'refs/heads/dev/x', remoteSha: ZERO });
  assert.equal(refs[1].remoteRef, 'refs/heads/old');
});

test('isPublicRemote recognises the public repository in its URL forms only', () => {
  const env = {};
  assert.equal(isPublicRemote('https://github.com/oar-sh/oar.git', env), true);
  assert.equal(isPublicRemote('https://github.com/oar-sh/oar', env), true);
  assert.equal(isPublicRemote('ssh://github.com/oar-sh/oar.git', env), true);
  assert.equal(isPublicRemote('https://github.com/oar-sh/oar-work.git', env), false, 'the private remote is not public');
  assert.equal(isPublicRemote('https://github.com/example-org/oar.git', env), false);
  assert.equal(isPublicRemote('/srv/git/public.git', { OAR_PUBLIC_REMOTE_RE: 'public\\.git$' }), true, 'overridable');
});

test('the public remote takes main and tags, and deletions of anything', () => {
  const ok = evaluatePublicRefs([
    { localRef: 'refs/heads/main', localSha: B, remoteRef: 'refs/heads/main', remoteSha: A },
    { localRef: 'refs/tags/v1.0.0', localSha: B, remoteRef: 'refs/tags/v1.0.0', remoteSha: ZERO },
    { localRef: '(delete)', localSha: ZERO, remoteRef: 'refs/heads/dev', remoteSha: A },
  ], { env: {}, isAncestor: () => true });
  assert.deepEqual(ok, []);
});

test('a topic branch is refused on the public remote, with the way out in the message', () => {
  const refs = [{ localRef: 'refs/heads/dev/x', localSha: B, remoteRef: 'refs/heads/dev/x', remoteSha: ZERO }];
  const violations = evaluatePublicRefs(refs, { env: {}, isAncestor: () => true });
  assert.equal(violations.length, 1);
  assert.match(violations[0], /only main and tags/);
  assert.match(violations[0], /git push work/);
  assert.deepEqual(evaluatePublicRefs(refs, { env: { OAR_ALLOW_PUBLIC_BRANCH: '1' }, isAncestor: () => true }), []);
});

test('rewriting the public main is refused unless explicitly allowed', () => {
  const refs = [{ localRef: 'refs/heads/main', localSha: B, remoteRef: 'refs/heads/main', remoteSha: A }];
  const violations = evaluatePublicRefs(refs, { env: {}, isAncestor: () => false });
  assert.match(violations[0], /rewrite published history/);
  assert.deepEqual(evaluatePublicRefs(refs, { env: { OAR_ALLOW_PUBLIC_REWRITE: '1' }, isAncestor: () => false }), []);
});

test('scanLogOutput flags added lines and commit messages, not removals or headers', () => {
  const log = [
    `commit ${A}`,
    'Author: Dev <dev@example.com>',
    'Name the acme-internal board in the fixture',
    '',
    'diff --git a/server/x.test.mjs b/server/x.test.mjs',
    '--- a/server/x.test.mjs',
    '+++ b/server/x.test.mjs',
    '@@ -1 +1,2 @@',
    "-const old = 'acme-internal';",
    "+const title = 'acme-internal';",
    "+const fine = 'report builder';",
    'diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml',
    '+  "resolved": "https://relay.corp.example9/x.tgz"',
  ].join('\n');
  const findings = scanLogOutput(log, PATTERNS);
  assert.equal(findings.length, 2);
  assert.equal(findings[0].file, null, 'the commit message');
  assert.equal(findings[1].file, 'server/x.test.mjs');
  assert.match(findings[1].label, /acme-internal/);
});

test('runPrePush: deletions only need no checks at all', () => {
  const code = runPrePush({
    remoteName: 'origin',
    remoteUrl: 'https://github.com/oar-sh/oar.git',
    stdin: `(delete) ${ZERO} refs/heads/dev ${A}\n`,
    env: {},
    log: () => {},
    runHygieneGuard: () => { throw new Error('must not run'); },
  });
  assert.equal(code, 0);
});

// lockfileViolations asks for all `<sha>:<path>` queries at once.
const lookupOf = (hasFile) => (queries) => queries.map((query) => hasFile(...query.split(':')));

test('a pushed commit with a package-lock.json beside pnpm-lock.yaml is refused, to any remote', () => {
  const tree = (...files) => lookupOf((sha, file) => sha === B && files.includes(file));
  const commitsOf = (ref) => [ref.localSha];
  const refs = [{ localRef: 'refs/heads/dev/x', localSha: B, remoteRef: 'refs/heads/dev/x', remoteSha: ZERO }];
  assert.deepEqual(lockfileViolations(refs, { commitsOf, lookup: tree('pnpm-lock.yaml') }), []);
  assert.deepEqual(lockfileViolations(refs, { commitsOf, lookup: tree('package-lock.json') }), [], 'a commit from before pnpm');
  assert.match(lockfileViolations(refs, { commitsOf, lookup: tree('pnpm-lock.yaml', 'package-lock.json') })[0], /refs\/heads\/dev\/x: commit bbbbbbb has a package-lock\.json beside pnpm-lock\.yaml/);
  const lines = [];
  const code = runPrePush({
    remoteName: 'work',
    remoteUrl: 'https://github.com/example-org/demo-work.git',
    stdin: `refs/heads/dev/x ${B} refs/heads/dev/x ${ZERO}\n`,
    env: {},
    log: (line) => lines.push(line),
    runHygieneGuard: () => { throw new Error('must not run'); },
    commitsOf,
    lookup: tree('pnpm-lock.yaml', 'package-lock.json'),
  });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /refusing to push to "work"[\s\S]*git rm package-lock\.json/);
});

test('every commit of the pushed range is checked for both locks, not only the tip', () => {
  const C = 'c'.repeat(40);
  // A is the tip; B in the middle has both locks; C only a package-lock.json.
  const trees = { [A]: ['pnpm-lock.yaml'], [B]: ['pnpm-lock.yaml', 'package-lock.json'], [C]: ['package-lock.json'] };
  const lookup = lookupOf((sha, file) => (trees[sha] || []).includes(file));
  const refs = [{ localRef: 'refs/heads/dev/x', localSha: A, remoteRef: 'refs/heads/dev/x', remoteSha: C }];
  const violations = lockfileViolations(refs, { commitsOf: () => [A, B], lookup });
  assert.equal(violations.length, 1);
  assert.match(violations[0], /^refs\/heads\/dev\/x: commit bbbbbbb has a package-lock\.json beside pnpm-lock\.yaml/);
  assert.deepEqual(lockfileViolations(refs, { commitsOf: () => [A, C], lookup }), [], 'a package-lock.json alone passes');
  const unlisted = lockfileViolations(refs, { commitsOf: () => { throw new Error('bad revision\nmore'); }, lookup });
  assert.deepEqual(unlisted, ['refs/heads/dev/x: could not list the commits being pushed (bad revision).'], 'fails closed');
  const unread = lockfileViolations(refs, { commitsOf: () => [A], lookup: () => { throw new Error('git died\nmore'); } });
  assert.deepEqual(unread, ['could not read the trees of the commits being pushed (git died).'], 'fails closed');
});

test('the tip is checked even when the remote already reaches it', () => {
  const lookup = lookupOf((sha) => sha === B);
  const refs = [{ localRef: 'refs/heads/dev/y', localSha: B, remoteRef: 'refs/heads/dev/y', remoteSha: ZERO }];
  // rev-list lists nothing new: the commit is on another ref of the remote.
  assert.match(lockfileViolations(refs, { commitsOf: () => [], lookup })[0], /^refs\/heads\/dev\/y: commit bbbbbbb has/);
});

test('the trees of a long pushed range are read by one git process', { skip: !hasGit() }, () => {
  const box = createSandbox({ withWorkRemote: false });
  try {
    box.commit('pnpm-lock.yaml', "lockfileVersion: '9.0'\n", 'Add the pnpm lock');
    for (let i = 0; i < 40; i += 1) box.commit('notes.md', `note ${i}\n`, `Note ${i}`);
    const middle = box.commit('package-lock.json', '{}\n', 'Install with npm by habit');
    box.git('rm', '-q', 'package-lock.json');
    box.git('commit', '-q', '-m', 'Drop the npm lock again');
    const tip = box.git('rev-parse', 'HEAD');
    let spawns = 0;
    let lookups = 0;
    const exec = (...args) => { spawns += 1; return execFileSync(...args); };
    const lines = [];
    // A remote with no tracking refs here: the range is the whole history.
    const code = runPrePush({
      remoteName: 'fresh',
      remoteUrl: 'https://example.com/fresh.git',
      stdin: `refs/heads/main ${tip} refs/heads/main ${ZERO}\n`,
      cwd: box.repo,
      env: {},
      log: (line) => lines.push(line),
      runHygieneGuard: () => true,
      lookup: (queries) => { lookups += 1; return batchHasFiles(queries, { cwd: box.repo, exec }); },
    });
    assert.equal(code, 1);
    assert.match(lines.join('\n'), new RegExp(`commit ${middle.slice(0, 7)} has`));
    assert.equal(lookups, 1, 'one lookup for all commits');
    assert.equal(spawns, 1, 'one git process for 45 commits');
    const answers = batchHasFiles([`${tip}:pnpm-lock.yaml`, `${tip}:package-lock.json`, `${middle}:package-lock.json`, `${tip}:notes.md`], { cwd: box.repo });
    assert.deepEqual(answers, [true, false, true, true]);
    assert.throws(() => batchHasFiles(['x'], { cwd: box.repo, exec: () => '' }), /answered 0 of 1 queries/, 'a short answer fails closed');
  } finally {
    box.cleanup();
  }
});

test('a package-lock.json added and removed again inside the pushed range is refused', { skip: !hasGit() }, () => {
  const box = createSandbox();
  try {
    box.commit('pnpm-lock.yaml', "lockfileVersion: '9.0'\n", 'Add the pnpm lock');
    box.git('push', '-q', 'work', 'main');
    const base = box.git('rev-parse', 'HEAD');
    box.git('checkout', '-q', '-b', 'dev/topic');
    const middle = box.commit('package-lock.json', '{}\n', 'Install with npm by habit');
    box.git('rm', '-q', 'package-lock.json');
    box.git('commit', '-q', '-m', 'Drop the npm lock again');
    const tip = box.commit('notes.md', 'plain\n', 'Add notes');
    const push = (stdin) => {
      const lines = [];
      const code = runPrePush({
        remoteName: 'work',
        remoteUrl: box.workDir,
        stdin,
        cwd: box.repo,
        env: {},
        log: (line) => lines.push(line),
        runHygieneGuard: () => true,
      });
      return { code, text: lines.join('\n') };
    };
    for (const remoteSha of [base, ZERO]) {
      const { code, text } = push(`refs/heads/dev/topic ${tip} refs/heads/dev/topic ${remoteSha}\n`);
      assert.equal(code, 1, `remote sha ${remoteSha.slice(0, 7)}: the push is refused`);
      assert.match(text, new RegExp(`commit ${middle.slice(0, 7)} has a package-lock\\.json beside pnpm-lock\\.yaml`));
    }
    // The old sha was never fetched here: the range falls back to the commits
    // on no ref of the remote, and still finds the middle commit.
    const unknown = 'e'.repeat(40);
    assert.match(push(`refs/heads/dev/topic ${tip} refs/heads/dev/topic ${unknown}\n`).text, new RegExp(`commit ${middle.slice(0, 7)} has`));
    assert.deepEqual(push(`refs/heads/main ${base} refs/heads/main ${ZERO}\n`), { code: 0, text: '' }, 'main alone has no package-lock.json');
    // A new ref at a commit the remote already has: rev-list lists nothing,
    // the tip is still checked.
    box.git('checkout', '-q', '-b', 'dev/both', base);
    const both = box.commit('package-lock.json', '{}\n', 'Both locks');
    box.git('update-ref', 'refs/remotes/work/dev/both', both);
    assert.equal(box.git('rev-list', both, '--not', '--remotes=work'), '', 'the remote reaches it');
    assert.match(push(`refs/heads/dev/again ${both} refs/heads/dev/again ${ZERO}\n`).text, new RegExp(`commit ${both.slice(0, 7)} has`));
  } finally {
    box.cleanup();
  }
});

test('runPrePush: a failing hygiene guard blocks a push to the private remote too', () => {
  const lines = [];
  const code = runPrePush({
    remoteName: 'work',
    remoteUrl: 'https://github.com/example-org/demo-work.git',
    stdin: `refs/heads/dev/x ${B} refs/heads/dev/x ${ZERO}\n`,
    env: {},
    log: (line) => lines.push(line),
    runHygieneGuard: () => false,
    commitsOf: () => [B],
    lookup: (queries) => queries.map(() => false),
  });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /hygiene guard failed/);
});

test('runPrePush: a topic branch never reaches the guard when aimed at the public remote', () => {
  const lines = [];
  const code = runPrePush({
    remoteName: 'origin',
    remoteUrl: 'https://github.com/oar-sh/oar.git',
    stdin: `refs/heads/dev/x ${B} refs/heads/dev/x ${ZERO}\n`,
    env: {},
    log: (line) => lines.push(line),
    runHygieneGuard: () => { throw new Error('must not run'); },
  });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /refusing to push to the public remote/);
});

test('scanPushedCommits reads the real range from a repository', { skip: !hasGit() }, () => {
  const box = createSandbox();
  try {
    const base = box.git('rev-parse', 'HEAD');
    box.commit('notes.md', 'plain text\n', 'Add notes');
    const leak = box.commit('server/fixture.mjs', "export const title = 'acme-internal';\n", 'Add a fixture');
    box.commit('server/fixture.mjs', "export const title = 'report builder';\n", 'Use a fictional title');
    const tip = box.git('rev-parse', 'HEAD');

    const refs = [{ localRef: 'refs/heads/main', localSha: tip, remoteRef: 'refs/heads/main', remoteSha: base }];
    const findings = scanPushedCommits(refs, { remoteName: 'origin', cwd: box.repo, patterns: PATTERNS });
    // The clean-up commit does not help: the leaking commit is still published.
    assert.equal(findings.length, 1);
    assert.equal(findings[0].commit, leak.slice(0, 7));
    assert.equal(findings[0].file, 'server/fixture.mjs');

    const code = runPrePush({
      remoteName: 'origin',
      remoteUrl: 'https://github.com/oar-sh/oar.git',
      stdin: `refs/heads/main ${tip} refs/heads/main ${base}\n`,
      cwd: box.repo,
      env: {},
      log: () => {},
      runHygieneGuard: () => true,
      patterns: PATTERNS,
    });
    assert.equal(code, 1, 'the push is refused');
  } finally {
    box.cleanup();
  }
});

test('a new ref is scanned only for commits the remote does not have yet', { skip: !hasGit() }, () => {
  const box = createSandbox();
  try {
    box.git('checkout', '-q', '-b', 'dev/topic');
    box.commit('a.md', 'one\n', 'Add a');
    const tip = box.git('rev-parse', 'HEAD');
    const refs = [{ localRef: 'refs/heads/dev/topic', localSha: tip, remoteRef: 'refs/heads/dev/topic', remoteSha: ZERO }];
    const seen = [];
    const patterns = [{ label: 'any added line', re: { test: (line) => { seen.push(line); return false; } } }];
    scanPushedCommits(refs, { remoteName: 'origin', cwd: box.repo, patterns });
    assert.ok(seen.includes('one'), 'the new commit was scanned');
    assert.equal(seen.includes('demo'), false, 'the commit already on the remote was not');
  } finally {
    box.cleanup();
  }
});

// Assembled at runtime: a token-shaped literal in this file would itself trip
// the suite guard, which scans every test file for secrets.
const EXAMPLE_TOKEN = `ghp_${'a'.repeat(30)}`;

test('the hygiene files are scanned for private names, and only for those', () => {
  const log = [
    `commit ${A}`,
    'Extend the guard',
    '',
    'diff --git a/server/test-hygiene.test.mjs b/server/test-hygiene.test.mjs',
    "+  assert.equal(flags(deny, 'acme-internal board'), true);",
    `+  const fake = '${EXAMPLE_TOKEN}';`,
    'diff --git a/scripts/pre-push.test.mjs b/scripts/pre-push.test.mjs',
    "+const host = 'https://relay.corp.example9/x';",
    'diff --git a/server/other.test.mjs b/server/other.test.mjs',
    `+const fake = '${EXAMPLE_TOKEN}';`,
  ].join('\n');
  const privateNamePatterns = buildDenylistPatterns(['acme-internal', 'corp.example9']);
  const findings = scanLogOutput(log, PATTERNS, { privateNamePatterns });
  const where = findings.map((f) => `${f.file}: ${f.label.replace(/ \(.*/, '')}`);
  assert.deepEqual(where, [
    'server/test-hygiene.test.mjs: name from the local hygiene denylist',
    'scripts/pre-push.test.mjs: name from the local hygiene denylist',
    'server/other.test.mjs: GitHub token',
  ], 'an example token is fine in a hygiene file, a private name is not');
});

test('scanIdentityHeaders flags a private name in an author or committer header', () => {
  const identityPatterns = buildDenylistPatterns(['corp.example9']);
  const text = [
    `${A}\tDev <dev@corp.example9>\tDev <1+octo-jane@users.noreply.example.com>`,
    `${B}\tDev <1+octo-jane@users.noreply.example.com>\tDev <1+octo-jane@users.noreply.example.com>`,
  ].join('\n');
  const findings = scanIdentityHeaders(text, identityPatterns);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].commit, A.slice(0, 7));
  assert.equal(findings[0].header, 'author');
});

test('a push to the public remote is refused when a commit header carries a private name', { skip: !hasGit() }, () => {
  const box = createSandbox();
  try {
    const base = box.git('rev-parse', 'HEAD');
    box.git('config', 'user.email', 'dev@corp.example9');
    box.commit('notes.md', 'plain text\n', 'Add notes');
    const tip = box.git('rev-parse', 'HEAD');
    const lines = [];
    const run = (identityPatterns) => runPrePush({
      remoteName: 'origin',
      remoteUrl: 'https://github.com/oar-sh/oar.git',
      stdin: `refs/heads/main ${tip} refs/heads/main ${base}\n`,
      cwd: box.repo,
      env: {},
      log: (line) => lines.push(line),
      runHygieneGuard: () => true,
      patterns: [],
      privateNamePatterns: [],
      identityPatterns,
    });
    assert.equal(run(buildDenylistPatterns(['corp.example9'])), 1);
    assert.match(lines.join('\n'), /\(author header\)/);
    assert.match(lines.join('\n'), /setup-git\.mjs --email/);
    assert.equal(run(buildDenylistPatterns(['acme-internal'])), 0, 'an unrelated denylist lets it through');
  } finally {
    box.cleanup();
  }
});

// The README Authors exception (matchesLeak in hygiene-patterns.mjs), read from
// the pushed commits themselves: the section is located in the README as of
// each commit, so an added line only passes when it lands inside Authors.
test('the gh account passes only as a profile link in the README Authors section', { skip: !hasGit() }, () => {
  const box = createSandbox();
  try {
    const patterns = [...buildAccountPatterns({ githubLogins: ['octo-jane'] }), ...PATTERNS];
    const link = '[octo-jane](https://github.com/octo-jane) · [other-dev](https://github.com/other-dev)';
    const scan = (from) => scanPushedCommits(
      [{ localRef: 'refs/heads/main', localSha: box.git('rev-parse', 'HEAD'), remoteRef: 'refs/heads/main', remoteSha: from }],
      { remoteName: 'origin', cwd: box.repo, patterns },
    ).map((f) => f.file || '(message)');

    let base = box.git('rev-parse', 'HEAD');
    box.commit('README.md', `demo\n\n## Documentation\n\nGuides.\n\n## Authors\n\n${link}\n`, 'README: Authors section');
    assert.deepEqual(scan(base), [], 'the Authors link passes');

    base = box.git('rev-parse', 'HEAD');
    box.commit('README.md', `demo\n\nMaintained by octo-jane.\n\n## Documentation\n\nGuides.\n\n## Authors\n\n${link}\n`, 'Credit the maintainer');
    assert.deepEqual(scan(base), ['README.md'], 'the bare login outside Authors fails');

    base = box.git('rev-parse', 'HEAD');
    box.commit('docs/team.md', `## Authors\n\n${link}\n`, 'Add a team page');
    assert.deepEqual(scan(base), ['docs/team.md'], 'the same link in another file fails');

    base = box.git('rev-parse', 'HEAD');
    box.commit('notes.md', 'plain\n', `Thanks ${link}`);
    assert.deepEqual(scan(base), ['(message)'], 'a commit message gets no exception');
  } finally {
    box.cleanup();
  }
});

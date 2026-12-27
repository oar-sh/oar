#!/usr/bin/env node
// git pre-push hook body (scripts/git-hooks/pre-push execs this).
//
// Two jobs, both about what becomes public:
//
//  1. The public repository only ever receives `main` and tags. Topic branches
//     go to the private working remote, where deleting a branch really does
//     get rid of it. On a public host a deleted branch's commits stay
//     fetchable by hash, so a leak pushed there cannot be taken back.
//  2. Nothing leaves with a leak in it: the suite's hygiene guard runs over
//     the working tree, and for the public remote the commits being pushed
//     (their messages and added lines) are scanned with the same patterns.
//
// git calls the hook with `<remote name> <remote url>` and feeds one line per
// ref on stdin: `<local ref> <local sha> <remote ref> <remote sha>`.
// Escape hatches are environment variables, never flags an agent might add by
// habit: OAR_ALLOW_PUBLIC_BRANCH=1, OAR_ALLOW_PUBLIC_REWRITE=1.

import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  AUTHORS_FILE,
  authorsSectionLines,
  buildIdentityHeaderPatterns,
  buildPrivateNamePatterns,
  buildPublishPatterns,
  matchesLeak,
} from './hygiene-patterns.mjs';

const ZERO_SHA_RE = /^0+$/;
const DEFAULT_PUBLIC_REMOTE_RE = /github\.com[:/]+oar-sh\/oar(?:\.git)?\/?$/i;
const PUBLIC_BRANCHES = new Set(['refs/heads/main']);
// Never scanned: the lockfile is machine-written noise.
const SCAN_SKIP_FILES = new Set(['pnpm-lock.yaml']);
// Scanned for private names only: these files have to spell out example
// secrets and fingerprints, but their examples are invented, so a denylist
// entry or the gh account in them is a real leak like anywhere else.
const HYGIENE_FILES = new Set(['server/test-hygiene.test.mjs', 'scripts/pre-push.test.mjs']);

export function parseRefLines(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [localRef, localSha, remoteRef, remoteSha] = line.split(/\s+/);
    return { localRef, localSha, remoteRef, remoteSha };
  }).filter((ref) => ref.remoteRef && ref.localSha);
}

export function isPublicRemote(url, env = process.env) {
  const custom = String(env.OAR_PUBLIC_REMOTE_RE || '').trim();
  const re = custom ? new RegExp(custom, 'i') : DEFAULT_PUBLIC_REMOTE_RE;
  return re.test(String(url || '').trim());
}

export function isDeletion(ref) {
  return ZERO_SHA_RE.test(String(ref?.localSha || ''));
}

/**
 * Which refs may go to the public remote. `isAncestor(a, b)` answers whether
 * commit a is an ancestor of b; it is injected so the rules are testable
 * without a repository.
 */
export function evaluatePublicRefs(refs, { env = process.env, isAncestor = () => true } = {}) {
  const violations = [];
  for (const ref of refs) {
    // Deleting is always fine: that is how old public branches get retired.
    if (isDeletion(ref)) continue;
    const name = String(ref.remoteRef || '');
    if (name.startsWith('refs/tags/')) continue;
    if (!PUBLIC_BRANCHES.has(name)) {
      if (env.OAR_ALLOW_PUBLIC_BRANCH === '1') continue;
      violations.push(
        `${name}: only main and tags go to the public repository. Push topic branches to the `
        + 'private remote (`git push work <branch>`); land finished work with `pnpm run land`.',
      );
      continue;
    }
    const isNew = ZERO_SHA_RE.test(String(ref.remoteSha || ''));
    if (!isNew && !isAncestor(ref.remoteSha, ref.localSha) && env.OAR_ALLOW_PUBLIC_REWRITE !== '1') {
      violations.push(`${name}: this push would rewrite published history (not a fast-forward).`);
    }
  }
  return violations;
}

/**
 * The lock is pnpm-lock.yaml. A pushed commit that has it and a root
 * package-lock.json too (an `npm install` by habit) is refused, to any remote:
 * every commit the push brings, not only the tip, so one added and removed
 * again inside the range is refused too. A package-lock.json alone (a commit
 * from before pnpm, or a revert to it) passes. `commitsOf(ref)` lists the
 * commits the ref brings and throws when it cannot (the push is refused); the
 * tip is checked even when the remote already has it. `lookup(queries)`
 * answers, for all `<sha>:<path>` queries at once, whether each tree has the
 * file; it throws when it cannot (the push is refused).
 */
export function lockfileViolations(refs, { commitsOf, lookup }) {
  const violations = [];
  const listed = [];
  const firstLine = (error) => String(error?.message || error).split('\n')[0];
  for (const ref of refs) {
    if (isDeletion(ref)) continue;
    try {
      listed.push({ ref, commits: [...new Set([ref.localSha, ...commitsOf(ref)])] });
    } catch (error) {
      violations.push(`${ref.remoteRef}: could not list the commits being pushed (${firstLine(error)}).`);
    }
  }
  const queries = listed.flatMap(({ commits }) => commits.flatMap((sha) => [`${sha}:package-lock.json`, `${sha}:pnpm-lock.yaml`]));
  const present = new Set();
  try {
    if (queries.length) lookup(queries).forEach((has, i) => { if (has) present.add(queries[i]); });
  } catch (error) {
    return [...violations, `could not read the trees of the commits being pushed (${firstLine(error)}).`];
  }
  for (const { ref, commits } of listed) {
    const bad = commits.filter((sha) => present.has(`${sha}:package-lock.json`) && present.has(`${sha}:pnpm-lock.yaml`));
    if (bad.length) {
      violations.push(`${ref.remoteRef}: ${bad.length === 1 ? 'commit' : 'commits'} ${bad.map((sha) => sha.slice(0, 7)).join(', ')} `
        + `${bad.length === 1 ? 'has' : 'have'} a package-lock.json beside pnpm-lock.yaml. `
        + 'Remove it (git rm package-lock.json) from those commits and install with pnpm.');
    }
  }
  return violations;
}

/**
 * Scan `git log -p` output: commit messages and added lines. Returns
 * `{ commit, file, line, label }` records; `file` is null for a message line.
 * `authorsSectionAt(sha)` returns the line numbers of the README's Authors
 * section at that commit (see matchesLeak); without it there is no exception.
 */
export function scanLogOutput(text, patterns, { privateNamePatterns = patterns, authorsSectionAt = () => null } = {}) {
  const findings = [];
  let commit = '';
  let sha = '';
  let file = null;
  let inMessage = false;
  let newLine = 0;
  let authors = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const commitMatch = raw.match(/^commit ([0-9a-f]{7,40})\b/);
    if (commitMatch) { sha = commitMatch[1]; commit = sha.slice(0, 7); file = null; inMessage = true; continue; }
    const fileMatch = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (fileMatch) {
      file = fileMatch[2];
      inMessage = false;
      newLine = 0;
      authors = file === AUTHORS_FILE ? authorsSectionAt(sha) : null;
      continue;
    }
    const hunkMatch = !inMessage && raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) { newLine = Number(hunkMatch[1]); continue; }
    let candidate = null;
    let active = patterns;
    let lineNo = 0;
    if (inMessage) {
      candidate = raw;
    } else if (raw.startsWith('+') && !raw.startsWith('+++')) {
      lineNo = newLine;
      newLine += 1;
      if (file && SCAN_SKIP_FILES.has(file)) continue;
      if (file && HYGIENE_FILES.has(file)) active = privateNamePatterns;
      candidate = raw.slice(1);
    } else if (raw.startsWith(' ')) {
      newLine += 1;
    }
    if (candidate === null) continue;
    const where = inMessage ? {} : { file, inAuthorsSection: Boolean(authors?.has(lineNo)) };
    for (const pattern of active) {
      if (matchesLeak(pattern, candidate, where)) {
        findings.push({ commit, file: inMessage ? null : file, line: candidate.trim().slice(0, 120), label: pattern.label });
      }
    }
  }
  return findings;
}

function git(args, { cwd } = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Author and committer of each commit. Input is the output of
 * `git log --format=%H%x09%an <%ae>%x09%cn <%ce>`.
 */
export function scanIdentityHeaders(text, identityPatterns) {
  const findings = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const [hash, author = '', committer = ''] = raw.split('\t');
    if (!hash) continue;
    for (const [role, value] of [['author', author], ['committer', committer]]) {
      for (const { label, re } of identityPatterns) {
        if (re.test(value)) findings.push({ commit: hash.slice(0, 7), file: null, header: role, line: role, label });
      }
    }
  }
  return findings;
}

/**
 * Whether each `<sha>:<path>` query names a file, from one
 * `git cat-file --batch-check` process for all of them (a push over the whole
 * history stays one process). Throws when git fails or answers short.
 */
export function batchHasFiles(queries, { cwd, exec = execFileSync } = {}) {
  const out = String(exec('git', ['cat-file', '--batch-check'], {
    cwd, input: `${queries.join('\n')}\n`, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  }));
  const lines = out.split('\n').filter((line, i, all) => i < all.length - 1 || line);
  if (lines.length !== queries.length) throw new Error(`git cat-file answered ${lines.length} of ${queries.length} queries`);
  return lines.map((line) => /^[0-9a-f]{40,64} blob \d+$/.test(line));
}

// The commits a ref brings: those after the remote's old sha, or for a new
// ref those on no ref of that remote yet.
function pushRange(ref, remoteName) {
  return ZERO_SHA_RE.test(String(ref.remoteSha || ''))
    ? [ref.localSha, '--not', `--remotes=${remoteName}`]
    : [`${ref.remoteSha}..${ref.localSha}`];
}

/**
 * Every commit `ref` brings to `remoteName`. When the remote's old sha is not
 * here (a forced push over commits never fetched), the commits on no ref of
 * that remote instead; throws when neither can be listed.
 */
export function pushedCommits(ref, { remoteName, cwd }) {
  const list = (range) => git(['rev-list', ...range], { cwd }).split(/\r?\n/).filter(Boolean);
  try {
    return list(pushRange(ref, remoteName));
  } catch (error) {
    if (ZERO_SHA_RE.test(String(ref.remoteSha || ''))) throw error;
    return list(pushRange({ ...ref, remoteSha: '0' }, remoteName));
  }
}

export function scanPushedCommits(refs, {
  remoteName,
  cwd,
  patterns,
  privateNamePatterns = patterns,
  identityPatterns = [],
}) {
  const findings = [];
  for (const ref of refs) {
    if (isDeletion(ref)) continue;
    const range = pushRange(ref, remoteName);
    let log = '';
    try {
      log = git(['log', '-p', '-U0', '--no-color', '--format=commit %H%n%B', ...range], { cwd });
    } catch (error) {
      findings.push({ commit: '', file: null, line: String(error?.message || error).split('\n')[0], label: 'could not read the commits being pushed' });
      continue;
    }
    const authorsSectionAt = (sha) => {
      try { return authorsSectionLines(git(['show', `${sha}:${AUTHORS_FILE}`], { cwd })); } catch { return null; }
    };
    for (const finding of scanLogOutput(log, patterns, { privateNamePatterns, authorsSectionAt })) {
      findings.push({ ...finding, ref: ref.remoteRef });
    }
    if (identityPatterns.length) {
      let headers = '';
      try { headers = git(['log', '--format=%H%x09%an <%ae>%x09%cn <%ce>', ...range], { cwd }); } catch { headers = ''; }
      for (const finding of scanIdentityHeaders(headers, identityPatterns)) findings.push({ ...finding, ref: ref.remoteRef });
    }
  }
  return findings;
}

export function runPrePush({
  remoteName,
  remoteUrl,
  stdin,
  cwd = process.cwd(),
  env = process.env,
  log = (line) => process.stderr.write(`${line}\n`),
  runHygieneGuard = defaultHygieneGuard,
  patterns = null,
  privateNamePatterns = null,
  identityPatterns = null,
  commitsOf = (ref) => pushedCommits(ref, { remoteName, cwd }),
  lookup = (queries) => batchHasFiles(queries, { cwd }),
} = {}) {
  const refs = parseRefLines(stdin);
  const pushed = refs.filter((ref) => !isDeletion(ref));
  if (!pushed.length) return 0; // deletions only: nothing is being published
  const publicRemote = isPublicRemote(remoteUrl, env);

  if (publicRemote) {
    const violations = evaluatePublicRefs(refs, {
      env,
      isAncestor: (older, newer) => {
        try { git(['merge-base', '--is-ancestor', older, newer], { cwd }); return true; } catch { return false; }
      },
    });
    if (violations.length) {
      log(`pre-push: refusing to push to the public remote "${remoteName}":`);
      for (const violation of violations) log(`  - ${violation}`);
      return 1;
    }
  }

  const lockViolations = lockfileViolations(pushed, { commitsOf, lookup });
  if (lockViolations.length) {
    log(`pre-push: refusing to push to "${remoteName}":`);
    for (const violation of lockViolations) log(`  - ${violation}`);
    return 1;
  }

  if (!runHygieneGuard({ cwd, log })) {
    log('pre-push: the hygiene guard failed; nothing was pushed. Fix the files named above.');
    return 1;
  }

  if (publicRemote) {
    const findings = scanPushedCommits(pushed, {
      remoteName,
      cwd,
      patterns: patterns || buildPublishPatterns(),
      privateNamePatterns: privateNamePatterns || buildPrivateNamePatterns(),
      identityPatterns: identityPatterns || buildIdentityHeaderPatterns(),
    });
    if (findings.length) {
      log('pre-push: the commits being published contain private or machine-specific text:');
      for (const f of findings.slice(0, 40)) {
        const where = f.header ? `(${f.header} header)` : (f.file || '(commit message)');
        log(`  - ${f.commit} ${where} — ${f.label}`);
      }
      if (findings.some((f) => f.header)) {
        log('A commit header carries a private name. Give this repository a neutral identity:');
        log('  node scripts/setup-git.mjs --email "<id>+<login>@users.noreply.github.com"');
        log('then recreate the commits; landing with node scripts/land.mjs does that.');
      }
      if (findings.length > 40) log(`  … and ${findings.length - 40} more`);
      log('Rewrite those commits (or land a squashed commit with `pnpm run land`) before publishing.');
      return 1;
    }
  }
  return 0;
}

function defaultHygieneGuard({ cwd, log }) {
  const result = spawnSync(process.execPath, ['--test', 'server/test-hygiene.test.mjs'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status === 0) return true;
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  for (const line of output.split(/\r?\n/)) {
    if (/Violations:| — |^✖|AssertionError/.test(line)) log(`  ${line.trim()}`);
  }
  return false;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const [remoteName = '', remoteUrl = ''] = process.argv.slice(2);
  const stdin = await readStdin();
  process.exit(runPrePush({ remoteName, remoteUrl, stdin, cwd: repoRoot }));
}

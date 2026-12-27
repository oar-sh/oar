#!/usr/bin/env node
// Trust-downgrade check of the lockfiles: refuses a locked version whose
// publish evidence is weaker than that of a version published before it,
// the mark of a release pushed by hand with a stolen maintainer token.
//
//   node scripts/npm-trust-check.mjs                   the checkout's locks
//   node scripts/npm-trust-check.mjs <lock.json>...    those lockfiles
//   node scripts/npm-trust-check.mjs --ref <commit>    a commit's locks
//   npm run check:trust                                the first form
//
// The locks are pnpm-lock.yaml (lockfileVersion 9.0, read
// by scripts/pnpm-lock.mjs) and server/agent-sdks/*/pin-lock.json.
// Every entry resolved from registry.npmjs.org counts (in a pnpm lock every
// entry, which may only name its integrity); the registry's full
// document of each package is read once from https://registry.npmjs.org/
// (Node's own fetch; behind a proxy set NODE_USE_ENV_PROXY=1).
//
// Evidence, strongest first: a staged publish (an approver), a trusted
// publisher with a provenance attestation, a provenance attestation, none.
// A finding is a locked version below the strongest evidence of any version
// published earlier (by the registry's `time`, not by semver); a stable
// version is compared with stable versions only. Field names, ranks and
// rules follow pnpm's trustPolicy, read in its source:
// pnpm/pnpm pnpm11/resolving/npm-resolver/src/trustChecks.ts at commit
// b065ea3eb78f4a1383ec5c4794faafa5b176261e (branch release/11).
//
// Exceptions: scripts/npm-trust-exceptions.json, [{ "package":
// "name@version", "reason": "..." }]. A listed version is skipped; an entry
// that skips nothing is reported, so the list shrinks again.
//
// Exit 1 on a finding or when a document cannot be read (fails closed).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  PNPM_LOCK, isPnpmLock, pnpmLockProblems, readPnpmLock, resolutionProblem,
} from './pnpm-lock.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REGISTRY = 'https://registry.npmjs.org/';
export const EXCEPTIONS_FILE = 'scripts/npm-trust-exceptions.json';
// The root lock is pnpm-lock.yaml; a package-lock.json at the root is none.
const ROOT_LOCKS = [PNPM_LOCK];
const PINS_DIR = 'server/agent-sdks';
const PIN_LOCK = 'pin-lock.json';

export const TRUST_RANK = { stagedPublish: 3, trustedPublisher: 2, provenance: 1 };
const TRUST_WORDS = {
  stagedPublish: 'staged publish',
  trustedPublisher: 'trusted publisher',
  provenance: 'provenance attestation',
};
export const describeEvidence = (evidence) => TRUST_WORDS[evidence] || 'no trust evidence';

/** The publish evidence of one version entry of a registry document, or undefined. */
export function trustEvidence(manifest) {
  if (manifest?._npmUser?.approver) return 'stagedPublish';
  if (manifest?._npmUser?.trustedPublisher && manifest?.dist?.attestations?.provenance) return 'trustedPublisher';
  if (manifest?.dist?.attestations?.provenance) return 'provenance';
  return undefined;
}

// semver's loose grammar (node-semver internal/re.js: LOOSE, built from
// MAINVERSIONLOOSE, PRERELEASELOOSE and BUILD), inline: no dependency.
const PRERELEASE_ID_LOOSE = '(?:\\d+|\\d*[a-zA-Z-][a-zA-Z0-9-]*)';
const SEMVER_LOOSE = new RegExp(`^[v=\\s]*\\d+\\.\\d+\\.\\d+`
  + `(?:-?(${PRERELEASE_ID_LOOSE}(?:\\.${PRERELEASE_ID_LOOSE})*))?`
  + '(?:\\+[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*)?$');

/**
 * A prerelease as pnpm reads it, `semver.prerelease(version, true)`: a
 * version that parses loosely with a prerelease part: 1.0.0-rc.1, and
 * loosely 1.0.0beta1 and 1.2.3- (its part is "-"); 1.0.10 is none.
 */
export function isPrerelease(version) {
  const text = String(version).trim();
  if (text.length > 256) return false;
  const match = SEMVER_LOOSE.exec(text);
  return Boolean(match?.[1]);
}

/**
 * Compares one version of a registry document with every version published
 * before it. Returns null, or { earlier, current } (evidence names; current
 * undefined for none). Throws when the document cannot date or hold the
 * version, as the check fails closed.
 */
export function trustDowngrade(doc, version) {
  if (!doc?.time || typeof doc.time !== 'object') throw new Error('the registry document has no "time"');
  const publishedAt = doc.time[version];
  if (!publishedAt) throw new Error(`the registry document has no time for ${version}`);
  const manifest = doc.versions?.[version];
  if (!manifest) throw new Error(`the registry document has no version ${version}`);
  const before = new Date(publishedAt);
  if (Number.isNaN(before.getTime())) throw new Error(`the registry document's time for ${version} is not a date: ${JSON.stringify(publishedAt)}`);
  const stableOnly = !isPrerelease(version);
  let earlier;
  for (const other of Object.keys(doc.versions)) {
    if (stableOnly && isPrerelease(other)) continue;
    const at = doc.time[other];
    if (!at || !(new Date(at) < before)) continue;
    const evidence = trustEvidence(doc.versions[other]);
    if (evidence && (!earlier || TRUST_RANK[evidence] > TRUST_RANK[earlier])) earlier = evidence;
    if (earlier === 'stagedPublish') break;
  }
  if (!earlier) return null;
  const current = trustEvidence(manifest);
  if (current && TRUST_RANK[current] >= TRUST_RANK[earlier]) return null;
  return { earlier, current };
}

function packageName(key) {
  return key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
}

/**
 * The name@version pairs of a lockfile resolved from registry.npmjs.org: of
 * a package-lock (v2/v3), or of a pnpm lock its entries with an integrity
 * alone (the others are shape problems).
 */
export function lockedPackages(lock) {
  if (isPnpmLock(lock)) {
    return lock.entries.filter((entry) => entry.name && entry.version && !resolutionProblem(entry.resolution))
      .map(({ name, version }) => ({ name, version }));
  }
  const out = [];
  for (const [key, entry] of Object.entries(lock?.packages || {})) {
    if (!key || entry.link || entry.inBundle || !String(entry.resolved || '').startsWith(REGISTRY)) continue;
    out.push({ name: entry.name || packageName(key), version: entry.version });
  }
  return out;
}

/** The lock entries the check passes over by design: links and bundled ones. */
export function skippedEntries(lock) {
  if (isPnpmLock(lock)) return 0;
  return Object.entries(lock?.packages || {}).filter(([key, entry]) => key && (entry?.link || entry?.inBundle)).length;
}

/**
 * What makes a lock unreadable for the check: not lockfileVersion 2 or 3
 * with a packages object, or an entry (not a link, not bundled) that does
 * not come from registry.npmjs.org and so would be skipped unseen.
 */
export function lockShapeProblems({ file, lock }) {
  if (isPnpmLock(lock)) return pnpmLockProblems(lock).map(({ key, problem }) => ({ id: `${file} ${key}`, problem }));
  if (![2, 3].includes(lock?.lockfileVersion) || !lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) {
    return [{ id: file, problem: `not a lockfileVersion 2 or 3 lock with a "packages" object (lockfileVersion ${JSON.stringify(lock?.lockfileVersion)})` }];
  }
  const problems = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key || entry?.link || entry?.inBundle) continue;
    if (!String(entry?.resolved || '').startsWith(REGISTRY)) {
      problems.push({ id: `${file} ${key}`, problem: `resolves to ${entry?.resolved || 'nothing'}, not ${REGISTRY}` });
    }
  }
  return problems;
}

/** name → version → the lock files that hold it. */
export function collectLocked(locks) {
  const byName = new Map();
  for (const { file, lock } of locks) {
    for (const { name, version } of lockedPackages(lock)) {
      if (!byName.has(name)) byName.set(name, new Map());
      const versions = byName.get(name);
      if (!versions.has(version)) versions.set(version, []);
      if (!versions.get(version).includes(file)) versions.get(version).push(file);
    }
  }
  return byName;
}

/** The exceptions list from its JSON text; throws on a malformed entry. */
export function parseExceptions(text) {
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error(`${EXCEPTIONS_FILE} must hold an array`);
  for (const entry of list) {
    if (!/^(@[^@/\s]+\/)?[^@/\s]+@[^@\s]+$/.test(String(entry?.package || ''))) {
      throw new Error(`${EXCEPTIONS_FILE}: "package" must be name@version: ${JSON.stringify(entry)}`);
    }
    if (!String(entry.reason || '').trim()) throw new Error(`${EXCEPTIONS_FILE}: ${entry.package} needs a "reason"`);
  }
  return list;
}

export function registryUrl(name) {
  return `${REGISTRY}${name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name)}`;
}

/**
 * The full registry document of a package (not the abbreviated one: it
 * lacks the evidence); `signal` is the run's limit.
 */
export async function fetchDocument(name, { fetchImpl = fetch, signal } = {}) {
  const response = await fetchImpl(registryUrl(name), {
    headers: { accept: 'application/json' },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function mapLimited(items, limit, fn, stopped = () => false) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stopped()) {
      const index = next++;
      await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Checks the locks. Returns { packages, versions, skipped, levels,
 * findings, failures, excepted, unused }; findings and failures make the
 * check fail. One limit, `timeoutMs`, holds for the whole run (a release
 * fails within minutes when the registry hangs); after the first fetch
 * that fails below HTTP (network) no new fetch starts.
 */
export async function checkTrust({
  locks, exceptions = [], fetchImpl = fetch, concurrency = 4, timeoutMs = 180_000,
}) {
  const byName = collectLocked(locks);
  const skip = new Map(exceptions.map((entry) => [entry.package, entry]));
  const used = new Set();
  const findings = [];
  const failures = locks.flatMap(lockShapeProblems);
  const excepted = [];
  // The locked versions' own evidence: all "none" would mean the registry
  // renamed the fields, which hides downgrades instead of finding them.
  const levels = { stagedPublish: 0, trustedPublisher: 0, provenance: 0, none: 0 };
  let versions = 0;
  const names = [...byName.keys()].sort();
  const limit = AbortSignal.timeout(timeoutMs);
  const read = new Set();
  let networkFailed = false;
  await mapLimited(names, concurrency, async (name) => {
    let doc;
    try {
      doc = await fetchDocument(name, { fetchImpl, signal: limit });
    } catch (error) {
      if (limit.aborted) return;
      if (!/^HTTP \d+$/.test(error.message)) networkFailed = true;
      read.add(name);
      const code = error.cause?.code ? ` (${error.cause.code})` : '';
      failures.push({ id: name, problem: `could not read ${registryUrl(name)}: ${error.message}${code}` });
      return;
    }
    read.add(name);
    for (const [version, files] of byName.get(name)) {
      versions += 1;
      const id = `${name}@${version}`;
      let downgrade;
      try {
        downgrade = trustDowngrade(doc, version);
      } catch (error) {
        failures.push({ id, files, problem: error.message });
        continue;
      }
      levels[trustEvidence(doc.versions[version]) || 'none'] += 1;
      if (!downgrade) continue;
      if (skip.has(id)) {
        used.add(id);
        excepted.push({ id, files, ...downgrade, reason: skip.get(id).reason });
      } else findings.push({ id, files, ...downgrade });
    }
  }, () => networkFailed || limit.aborted);
  const unread = names.filter((name) => !read.has(name));
  if (limit.aborted) {
    failures.push({ id: 'registry', problem: `the npm registry (${REGISTRY}) did not answer within the check's limit of ${timeoutMs / 1000} s; ${unread.length} packages not checked` });
  } else if (unread.length) {
    failures.push({ id: 'registry', problem: `stopped after a network failure reaching the npm registry (${REGISTRY}); ${unread.length} packages not checked` });
  }
  if (!versions && !failures.length) {
    failures.push({ id: 'locks', problem: 'no locked version was checked' });
  }
  const byId = (a, b) => a.id.localeCompare(b.id);
  return {
    packages: names.length,
    versions,
    skipped: locks.reduce((sum, { lock }) => sum + skippedEntries(lock), 0),
    levels,
    findings: findings.sort(byId),
    failures: failures.sort(byId),
    excepted: excepted.sort(byId),
    unused: exceptions.filter((entry) => !used.has(entry.package)).map((entry) => entry.package),
  };
}

/** One line per finding, failure, excepted and unused entry, then a summary. */
export function formatReport(result, lockCount) {
  const lines = [];
  for (const f of result.findings) {
    lines.push(`DOWNGRADE ${f.id} (${f.files.join(', ')}): earlier versions had ${describeEvidence(f.earlier)}, this one has ${describeEvidence(f.current)}`);
  }
  for (const f of result.failures) lines.push(`FAILED ${f.id}${f.files ? ` (${f.files.join(', ')})` : ''}: ${f.problem}`);
  for (const f of result.excepted) {
    lines.push(`excepted ${f.id}: ${describeEvidence(f.earlier)} before, ${describeEvidence(f.current)} now (${f.reason})`);
  }
  for (const id of result.unused) lines.push(`unused exception ${id}: it skips nothing; remove it from ${EXCEPTIONS_FILE}`);
  lines.push(`npm-trust-check: ${result.versions} versions of ${result.packages} packages in ${lockCount} locks: `
    + `${result.findings.length} downgrades, ${result.failures.length} unreadable, ${result.excepted.length} excepted, `
    + `${result.skipped ?? 0} lock entries passed over (links, bundled)`);
  const { stagedPublish = 0, trustedPublisher = 0, provenance = 0, none = 0 } = result.levels || {};
  lines.push(`locked versions by evidence: ${stagedPublish} staged publish, ${trustedPublisher} trusted publisher, `
    + `${provenance} provenance, ${none} none`);
  return lines;
}

export const trustFailed = (result) => result.findings.length > 0 || result.failures.length > 0;

/** The lock paths (repo-relative, "/") among a tree's file paths. */
export function lockPaths(files) {
  const pins = new RegExp(`^${PINS_DIR}/[^/]+/${PIN_LOCK}$`);
  return files.filter((file) => ROOT_LOCKS.includes(file) || pins.test(file)).sort();
}

/** A lock from its text: a pnpm lock by its name (.yaml), else JSON. */
export function parseLock(file, text) {
  return /\.ya?ml$/i.test(file) ? readPnpmLock(text) : JSON.parse(text);
}

function listDir(dir) {
  const pinsDir = path.join(dir, ...PINS_DIR.split('/'));
  const pins = fs.existsSync(pinsDir) ? fs.readdirSync(pinsDir).map((id) => `${PINS_DIR}/${id}/${PIN_LOCK}`) : [];
  return [...ROOT_LOCKS, ...pins].filter((file) => fs.existsSync(path.join(dir, ...file.split('/'))));
}

/** The locks and the exceptions of a folder holding the repository's tree. */
export function readTree(dir) {
  const read = (file) => fs.readFileSync(path.join(dir, ...file.split('/')), 'utf8');
  const locks = lockPaths(listDir(dir)).map((file) => ({ file, lock: parseLock(file, read(file)) }));
  const exceptionsPath = path.join(dir, ...EXCEPTIONS_FILE.split('/'));
  const exceptions = fs.existsSync(exceptionsPath) ? parseExceptions(fs.readFileSync(exceptionsPath, 'utf8')) : [];
  return { locks, exceptions };
}

/** The locks and the exceptions of a commit. */
export function readRef(ref, { repo = repoRoot } = {}) {
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  const files = git('ls-tree', '-r', '--name-only', '--end-of-options', ref, '--', ...ROOT_LOCKS, PINS_DIR, EXCEPTIONS_FILE).split('\n').filter(Boolean);
  const show = (file) => git('show', `${ref}:${file}`);
  const locks = lockPaths(files).map((file) => ({ file, lock: parseLock(file, show(file)) }));
  const exceptions = files.includes(EXCEPTIONS_FILE) ? parseExceptions(show(EXCEPTIONS_FILE)) : [];
  return { locks, exceptions };
}

/**
 * Runs the check on a tree (pack-release.mjs): resolves with the report
 * lines, rejects with them when the check fails.
 */
export async function assertTrustedTree(dir, options = {}) {
  const { locks, exceptions } = readTree(dir);
  const result = await checkTrust({ locks, exceptions, ...options });
  const lines = formatReport(result, locks.length);
  if (trustFailed(result)) throw new Error(`the npm trust check refused the locks:\n${lines.join('\n')}`);
  return lines;
}

export async function main(argv, {
  repo = repoRoot,
  fetchImpl = fetch,
  out = (text) => console.log(text),
  error = (text) => console.error(text),
} = {}) {
  let input;
  try {
    const refAt = argv.indexOf('--ref');
    if (refAt >= 0) {
      if (!argv[refAt + 1] || argv.length !== 2) throw new Error('--ref takes one commit and nothing else');
      input = readRef(argv[refAt + 1], { repo });
    } else if (argv.some((arg) => arg.startsWith('-'))) {
      throw new Error(`unknown option ${argv.find((arg) => arg.startsWith('-'))}`);
    } else if (argv.length) {
      const { exceptions } = readTree(repo);
      // Named locks are part of the tree (agent-sdk-lock.mjs checks one new
      // lock): an exception for another lock is not unused.
      input = { exceptions, partial: true, locks: argv.map((file) => ({ file, lock: parseLock(file, fs.readFileSync(file, 'utf8')) })) };
    } else input = readTree(repo);
  } catch (e) {
    error(`npm-trust-check: ${e.message}`);
    return 2;
  }
  if (!input.locks.length) {
    error('npm-trust-check: no lockfile to check');
    return 2;
  }
  const result = await checkTrust({ locks: input.locks, exceptions: input.exceptions, fetchImpl });
  if (input.partial) result.unused = [];
  const lines = formatReport(result, input.locks.length);
  const failed = trustFailed(result);
  for (const line of lines) (failed ? error : out)(line);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

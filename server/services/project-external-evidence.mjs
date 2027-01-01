'use strict';

// External evidence: an implemented, verified or merged booking whose commit
// lives in another repository than the project's own (update_slice `repo`,
// project-service.mjs setSliceState and markMerged). The repository is named
// as a remote URL or a plain name; it is only ever compared with a
// checkout's remotes (project-commit-check.mjs), never fetched or run.
//
// Its commit is checked only when the calling session's checkout has a
// remote of that repository and a branch is named: an ok check on that
// branch is kept as `checked: "ok"`; anything else is kept as unchecked.
// Such a check never stands for the project's own repository: the record
// sits inside the booking (`external`) and leaves the slice's commit check
// at none, so re-checks, the drift watch and merged marks of the project's
// repo never read it.

import { isValidBranchName, normalizeRepoUrl } from './project-commit-check.mjs';
import { checkRefBranch } from './project-slice-target.mjs';

export const EXTERNAL_REPO_MAX = 200;
export const EXTERNAL_BRANCH_MAX = 200;

const REPO_CHARS_RE = /^[A-Za-z0-9][A-Za-z0-9._~:/@+-]*$/;
const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
const SCHEMES = new Set(['https', 'http', 'ssh', 'git', 'git+ssh', 'ssh+git']);
// The scp-like form, user@host:path (a host of two characters at least, so a
// drive letter is never one).
const SCP_RE = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]{2,}:[^/]/;
const FUTURE_MS = 5 * 60 * 1000;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The repository of external evidence: { repo, checkable } or { error }.
 * `checkable` is a remote URL a checkout's remotes can match; a plain name
 * is stored as named and never checked.
 */
export function readExternalRepo(value) {
  if (value !== undefined && value !== null && typeof value !== 'string') return { error: 'repo must be text: a remote URL or a name' };
  const repo = text(value);
  if (!repo) return { error: 'repo is required: a remote URL or a name' };
  if (repo.length > EXTERNAL_REPO_MAX) return { error: `repo is longer than ${EXTERNAL_REPO_MAX} characters` };
  if (!REPO_CHARS_RE.test(repo) || repo.includes('..')) {
    return { error: 'repo may hold letters, digits and . _ ~ : / @ + - only, start with a letter or digit, and no ".."' };
  }
  const scheme = SCHEME_RE.exec(repo);
  if (!scheme && repo.includes('://')) return { error: 'repo has a malformed scheme' };
  if (scheme && !SCHEMES.has(scheme[1].toLowerCase())) return { error: `repo scheme ${scheme[1]} is not taken: use https, http, ssh or git` };
  const rest = scheme ? repo.slice(scheme[0].length) : repo;
  const head = rest.split('/')[0];
  if (head.includes('@') && head.slice(0, head.lastIndexOf('@')).includes(':')) return { error: 'repo may not hold a password' };
  const key = scheme || SCP_RE.test(repo) ? normalizeRepoUrl(repo) : null;
  return { repo, checkable: !!key && !key.startsWith('file:') };
}

/**
 * External evidence as a booking takes it: { value: { repo, checkable,
 * branch, note } } or { error, field }. Input: { repo, branch?, note? }.
 */
export function readExternalEvidence(input, { noteMax = 4_000 } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'external evidence is { repo, branch?, note? }', field: 'repo' };
  const repo = readExternalRepo(input.repo);
  if (repo.error) return { error: repo.error, field: 'repo' };
  const branch = text(input.branch);
  if (branch && (branch.length > EXTERNAL_BRANCH_MAX || !isValidBranchName(branch))) return { error: 'branch is not a valid branch name', field: 'branch' };
  const note = text(input.note);
  if (note.length > noteMax) return { error: `the note is longer than ${noteMax} characters`, field: 'checkNote' };
  return { value: { repo: repo.repo, checkable: repo.checkable, branch: branch || null, note: note || null } };
}

// The own-repo test folds case and spelling: refusing one spelling too many
// is safe, letting one through is not.
function foldedKey(url) {
  const key = normalizeRepoUrl(url);
  return key ? key.toLowerCase() : null;
}

// A repository as path segments, host first: no scheme, user info, "file:",
// ".git" or extra slashes; the host's colon (a port, or the scp form's path)
// becomes a slash. "git@example.com:demo/alpha.git" -> example.com, demo, alpha.
function repoSegments(value) {
  let rest = value.toLowerCase().replace(/\\/g, '/')
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^file:/, '')
    .replace(/^[^/@]*@/, '').replace(':', '/').replace(/\/{2,}/g, '/');
  for (let before = ''; before !== rest;) {
    before = rest;
    rest = rest.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  }
  return rest ? rest.split('/') : [];
}

// Segments without a port right after the host.
function withoutPort(parts) {
  return /^\d+$/.test(parts[1] || '') ? [parts[0], ...parts.slice(2)] : parts;
}

/**
 * Whether the named repository is the project's own (projectUrl, its repo
 * line's URL or local path): any spelling of that URL (with or without a
 * scheme, user info or port), or a name equal to the end of its path
 * ("alpha", "demo/alpha", "example.com/demo/alpha", with or without ".git").
 * The project's own commits go through its own check, never as external
 * evidence.
 */
export function isProjectRepo(repo, projectUrl) {
  const own = foldedKey(projectUrl);
  const named = text(repo);
  if (!own || !named) return false;
  if (foldedKey(named) === own) return true;
  const ownParts = repoSegments(own);
  const parts = repoSegments(named);
  if (!parts.length) return false;
  const name = parts.join('/');
  if (ownParts.some((_, index) => ownParts.slice(index).join('/') === name)) return true;
  return !own.startsWith('file:') && withoutPort(parts).join('/') === withoutPort(ownParts).join('/');
}

/** The repo line the calling relay checks the commit against, or null (a name, or no branch). */
export function externalCheckRepo(value) {
  return value?.checkable && value.branch ? { url: value.repo, branch: value.branch } : null;
}

/**
 * The stored record: { repo, branch, note, checked, check? }, or { failed }
 * when the check found the commit missing or off that branch. `check` is a
 * commit check already read (readCommitCheck) or null; only a check of this
 * repository's branch counts, any other leaves the evidence unchecked.
 */
export function externalRecord(value, check, nowMs = Date.now()) {
  const counts = !!check && !!externalCheckRepo(value) && Date.parse(check.checkedAt) <= nowMs + FUTURE_MS
    && (check.result === 'missing' || check.result === 'pending' || checkRefBranch(check) === value.branch);
  if (counts && (check.result === 'missing' || check.result === 'not_on_target')) return { failed: check };
  const ok = counts && check.result === 'ok';
  return {
    record: {
      repo: value.repo,
      branch: value.branch,
      note: value.note,
      checked: ok ? 'ok' : 'unchecked',
      ...(ok ? { check: { result: 'ok', ...(check.ref ? { ref: check.ref } : {}), checkedAt: check.checkedAt, relayId: check.relayId } } : {}),
    },
  };
}

/**
 * project-service's external evidence: its record, or null. check() is the
 * caller relay's, never the project's. With the owner's switch
 * (repoValue.externalChecked) verified and merged need a passing check;
 * implemented and the owner are exempt.
 */
export function externalEvidenceOf(repoValue, input, { commit, check, to, person, fail, errors, noteMax, nowMs }) {
  if (input == null) return null;
  const read = readExternalEvidence(input, { noteMax });
  if (read.error) fail(errors.invalid, read.error, { field: read.field });
  // The project's own repository is never external: its commits take its own check.
  if (isProjectRepo(read.value.repo, repoValue?.url)) {
    fail(errors.invalid, 'repo is this project\'s own repository: book the commit without repo, so the project\'s own check runs', { field: 'repo' });
  }
  if (!commit) fail(errors.evidenceRequired, 'external evidence names the full commit id', { fields: ['commit'] });
  const out = externalRecord(read.value, check(), nowMs);
  if (out.failed) fail(errors.commitCheckFailed, `the commit check in ${read.value.repo} failed: ${out.failed.evidence}`, { check: out.failed });
  if (!person && to !== 'implemented' && repoValue?.externalChecked === true && out.record.checked !== 'ok') {
    fail(errors.evidenceRequired, `this project takes external evidence only with a passing check of its URL, branch and full commit${read.value.checkable ? '' : ' (a name alone can\'t be checked)'}`, { field: 'repo' });
  }
  return out.record;
}

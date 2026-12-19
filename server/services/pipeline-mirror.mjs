'use strict';

// A pipeline's repo mirror: the optional header property `mirror: <path>`
// names a file in the pipeline's cwd on its home relay, and every saved
// revision is written there, so the repository's own lane can commit it.
// This relay never commits.
//
// The file is never overwritten blindly. The state kept per pipeline
// (pipelines.mirror_json) is { path, sha256, writtenAt, rev, warning }: the
// hash of what was last written there (or found there equal to the text).
// When the file on disk has another hash, somebody changed it: nothing is
// written, and the state gets the warning `mirror_changed`. The owner then
// takes the file as a new revision (import) or has it overwritten. The
// same holds for a file that is already there on the first write.
//
// Hashes are taken over the text with LF line ends, so a checkout that
// turns them into CRLF is not a change.
//
// The pipeline's cwd is its default executor's `cwd`: absolute, or relative
// to `root` (the pipeline root, pipeline-root.mjs: the relay's pipeline
// folder when one is set, else its workspace root); without one it is `root`
// itself. With a pipeline folder set, the cwd must lie inside that folder,
// links resolved (`mirror_outside`); a folder that is gone is
// `mirror_cwd_missing`.
// A cwd with placeholders ({{...}}) names no single folder, so such a
// pipeline cannot be mirrored (warning `mirror_no_cwd`). The mirror path is
// relative and must stay inside that folder, links resolved. The file itself
// must not be a link (`mirror_outside`) and must be a plain file when it is
// there (`mirror_not_file`); reading and writing check it the same way, and
// a read never waits on a pipe.

import { createHash, randomBytes } from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';

import { mirrorPathProblem } from '../../shared/pipeline-format.mjs';
import { pipelineRealPath, pipelineRootLabel, pipelineRootOf } from './pipeline-root.mjs';

export const MIRROR_WARNINGS = Object.freeze({
  changed: 'mirror_changed',
  noCwd: 'mirror_no_cwd',
  cwdMissing: 'mirror_cwd_missing',
  outside: 'mirror_outside',
  notFile: 'mirror_not_file',
  failed: 'mirror_failed',
});

// The largest mirror file read; a pipeline's file is far smaller (PIPELINE_LIMITS.text).
export const MIRROR_READ_MAX = 1024 * 1024;

const lf = (text) => String(text ?? '').replace(/\r\n?/g, '\n');

export function hashMirrorText(text) {
  return createHash('sha256').update(lf(text), 'utf8').digest('hex');
}

const warning = (code, message, extra = {}) => ({ warning: { code, message, ...extra } });

/** The folder a pipeline's mirror path is relative to: { cwd } or { warning }. */
export function resolveMirrorCwd(model, root) {
  const { root: base, kind, problem } = pipelineRootOf(root);
  if (problem) return warning(MIRROR_WARNINGS.cwdMissing, `${pipelineRootLabel(kind)} ${base} cannot be used: ${problem}`);
  const cwd = typeof model?.executor?.cwd === 'string' ? model.executor.cwd.trim() : '';
  if (cwd.includes('{{')) return warning(MIRROR_WARNINGS.noCwd, 'the pipeline\'s cwd has placeholders, so it names no single folder to mirror into');
  if (cwd && path.isAbsolute(cwd)) return { cwd: path.resolve(cwd) };
  if (!base) return warning(MIRROR_WARNINGS.noCwd, 'the pipeline has no absolute cwd and this relay has no workspace root to resolve it in');
  return { cwd: path.resolve(base, cwd || '.') };
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** The mirror file's full path: { target } or { warning }. */
export function resolveMirrorTarget(model, root, fs = nodeFs) {
  const problem = mirrorPathProblem(model?.mirror);
  if (problem) return warning(MIRROR_WARNINGS.outside, problem);
  const base = resolveMirrorCwd(model, root);
  if (base.warning) return base;
  let realCwd;
  try {
    if (!fs.statSync(base.cwd).isDirectory()) throw new Error('not a folder');
    realCwd = pipelineRealPath(base.cwd, fs);
  } catch {
    return warning(MIRROR_WARNINGS.cwdMissing, `the pipeline's cwd is not a folder on this relay: ${base.cwd}`);
  }
  // A set pipeline folder confines the cwd, absolute ones too (both sides real paths).
  const pipelineRoot = pipelineRootOf(root);
  if (pipelineRoot.kind === 'pipeline') {
    const where = pipelineRootLabel(pipelineRoot.kind);
    let realRoot;
    try {
      realRoot = pipelineRealPath(pipelineRoot.root, fs);
    } catch {
      return warning(MIRROR_WARNINGS.cwdMissing, `${where} ${pipelineRoot.root} does not exist or cannot be read`);
    }
    if (!isInside(realRoot, realCwd)) return warning(MIRROR_WARNINGS.outside, `the pipeline's cwd ${base.cwd} is outside ${where}`);
  }
  const target = path.resolve(realCwd, model.mirror);
  if (!isInside(realCwd, target) || target === realCwd) return warning(MIRROR_WARNINGS.outside, 'the mirror path leaves the pipeline\'s cwd');
  // The nearest folder that exists above the file must still be inside the cwd once links are resolved.
  let existing = path.dirname(target);
  while (!fs.existsSync(existing) && existing !== path.dirname(existing)) existing = path.dirname(existing);
  try {
    if (!isInside(realCwd, pipelineRealPath(existing, fs))) return warning(MIRROR_WARNINGS.outside, 'the mirror path leaves the pipeline\'s cwd through a link');
  } catch {
    return warning(MIRROR_WARNINGS.outside, 'the mirror path cannot be resolved');
  }
  // The file itself: a link is never followed, and only a plain file (or none yet) is read or replaced.
  let stat = null;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error?.code !== 'ENOENT') return warning(MIRROR_WARNINGS.outside, 'the mirror path cannot be resolved');
  }
  if (stat?.isSymbolicLink()) return warning(MIRROR_WARNINGS.outside, 'the mirror file is a link; it must be a plain file inside the pipeline\'s cwd');
  if (stat && !stat.isFile()) return warning(MIRROR_WARNINGS.notFile, 'the mirror path is not a plain file');
  return { target };
}

/** The file at `target` (checked by resolveMirrorTarget), or null when there is none. */
function readFileOrNull(fs, target) {
  const { O_RDONLY = 0, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants || nodeFs.constants;
  let fd;
  try {
    // No link followed, and no wait on a pipe put there since the check.
    fd = fs.openSync(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('the mirror path is not a plain file');
    if (stat.size > MIRROR_READ_MAX) throw new Error(`the mirror file is larger than ${MIRROR_READ_MAX} bytes`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function writeWhole(fs, target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, text, 'utf8');
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // The temporary file may never have been made.
    }
    throw error;
  }
}

/**
 * Brings the mirror file in line with a pipeline's text and answers the new
 * mirror state (null when the pipeline has no mirror). `previous` is the
 * state kept so far. `write: false` only compares (a read that notices a
 * changed file); `force: true` overwrites whatever is there. Never throws:
 * a failure is the warning `mirror_failed`.
 */
export function syncMirror({ model, text, previous = null, root = null, fs = nodeFs, at, rev = null, write = true, force = false }) {
  if (typeof model?.mirror !== 'string') return null;
  const samePath = previous && previous.path === model.mirror;
  const state = {
    path: model.mirror,
    sha256: samePath ? previous.sha256 || null : null,
    writtenAt: samePath ? previous.writtenAt || null : null,
    rev: samePath ? previous.rev ?? null : null,
    warning: null,
  };
  try {
    const resolved = resolveMirrorTarget(model, root, fs);
    if (resolved.warning) return { ...state, warning: resolved.warning };
    const wanted = hashMirrorText(text);
    const disk = readFileOrNull(fs, resolved.target);
    const diskHash = disk == null ? null : hashMirrorText(disk);
    if (diskHash === wanted) return { ...state, sha256: wanted, writtenAt: state.sha256 === wanted ? state.writtenAt : at, rev: state.sha256 === wanted ? state.rev : rev };
    const ours = diskHash == null || (state.sha256 && diskHash === state.sha256);
    if (!force && !ours) {
      return {
        ...state,
        warning: {
          code: MIRROR_WARNINGS.changed,
          message: state.sha256
            ? 'the mirror file was changed on disk since it was last written: import it as a new revision, or overwrite it'
            : 'a file is already at the mirror path: import it as a new revision, or overwrite it',
          diskSha256: diskHash,
        },
      };
    }
    if (!write && !force) return state;
    writeWhole(fs, resolved.target, lf(text));
    return { ...state, sha256: wanted, writtenAt: at, rev };
  } catch (error) {
    return { ...state, warning: { code: MIRROR_WARNINGS.failed, message: `the mirror file could not be written: ${error?.message || error}` } };
  }
}

/**
 * A mirror state as a paired relay's agent sees it (`relay`: this relay's
 * name): a warning that holds a path here names this relay instead. What is
 * stored, and what this relay's own owner and agents see, keep the path.
 */
export function pairedMirrorState(state, relay) {
  const stored = state?.warning;
  if (!stored || typeof stored.message !== 'string') return state ?? null;
  const name = String(relay ?? '').trim();
  const on = name ? `relay "${name}"` : 'the relay that keeps it';
  const message = stored.message;
  const kind = message.startsWith('this relay\'s workspace root') ? 'workspace' : 'pipeline';
  const label = pipelineRootLabel(kind, name);
  let shown = message;
  if (stored.code === MIRROR_WARNINGS.cwdMissing) {
    const unusable = /^this relay's (?:pipeline folder|workspace root) .*? cannot be used: (.*)$/s.exec(message);
    if (unusable) shown = `${label} cannot be used: ${unusable[1]}`;
    else if (message.startsWith('the pipeline\'s cwd ')) shown = `the pipeline's cwd is not a folder on ${on}`;
    else shown = `${label} does not exist or cannot be read`;
  } else if (stored.code === MIRROR_WARNINGS.outside) {
    if (message.startsWith('the pipeline\'s cwd ')) shown = `the pipeline's cwd is outside ${label}`;
  } else if (stored.code === MIRROR_WARNINGS.failed) {
    if (message.startsWith('the mirror file could not be read')) shown = `the mirror file on ${on} could not be read`;
    else if (message.startsWith('the mirror file could not be written')) shown = `the mirror file on ${on} could not be written`;
  } else if (![MIRROR_WARNINGS.changed, MIRROR_WARNINGS.noCwd, MIRROR_WARNINGS.notFile].includes(stored.code)) {
    shown = `the mirror on ${on} has a problem (${stored.code || 'unknown'})`;
  }
  return { ...state, warning: { ...stored, message: shown } };
}

/** The mirror file as it is on disk: { text, sha256 }, or { warning } when it cannot be read. */
export function readMirrorFile({ model, root = null, fs = nodeFs }) {
  if (typeof model?.mirror !== 'string') return warning(MIRROR_WARNINGS.outside, 'the pipeline has no mirror path');
  try {
    const resolved = resolveMirrorTarget(model, root, fs);
    if (resolved.warning) return resolved;
    const disk = readFileOrNull(fs, resolved.target);
    if (disk == null) return warning(MIRROR_WARNINGS.failed, 'there is no file at the mirror path');
    return { text: lf(disk), sha256: hashMirrorText(disk) };
  } catch (error) {
    return warning(MIRROR_WARNINGS.failed, `the mirror file could not be read: ${error?.message || error}`);
  }
}

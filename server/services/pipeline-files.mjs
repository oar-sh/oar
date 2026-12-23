'use strict';

// The file registry of pipeline runs: the files, images, 3D models,
// audio, video and folders a step hands on, on the run's home relay.
//
// When a step hands on its result, `beforeResult` looks at each file ref of
// a local relay with small reads only (realpath, lstat, stat, the first
// SNIFF_BYTES), so the event loop is never held by a large file:
//   - the real path must lie inside the step's working directory or the
//     run's own directory (`<data>/pipelines/runs/<run>`); a symlink is
//     refused, and so is a path outside both;
//   - size, mtime, the media type sniffed from the first bytes and, for a
//     PNG, JPEG or WebP image, its width and height go onto the ref (the
//     port constraints are checked on these), with `fileId`;
//   - a folder gets the count of its files and their extensions (not
//     recursive).
// Each file gets a row in state `hashing`; its sha256 is read afterwards by a
// streamed hash queue, HASH_PARALLEL at a time. A file whose size or mtime
// changed meanwhile turns `gone`. Consumers wait for the hash (`whenReady`)
// or are refused while it runs (`fileForUse`). `resume` hashes again at boot
// what the last process left in `hashing`.
//
// Refs of other relays are left as they are here (pipeline-file-copy.mjs copies them).
// Files stay where the step wrote them; nothing here deletes them.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readImageHeader } from '../../shared/image-header.mjs';
import { FILE_PORT_TYPES, checkPortValue, listItemPort, portConstraints } from '../../shared/pipeline-ports.mjs';
import { createPipelineFileRepository } from '../repositories/pipeline-file-repository.mjs';
import { sniffMimeType } from './mime-sniffer.mjs';
import { sniffAudio, sniffText } from './media-measure.mjs';

export const SNIFF_BYTES = 64 * 1024;
export const HASH_PARALLEL = 2;
export const FILE_REF_TYPES = Object.freeze([...FILE_PORT_TYPES, 'folder']);
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Why a ref is refused, and why a registered file turned gone.
export const PIPELINE_FILE_REFUSALS = Object.freeze({
  relative: 'is not an absolute path and the step has no working directory',
  notLocal: 'is a network, device or drive-relative path; only local paths are read',
  missing: 'does not exist',
  symlink: 'is a symbolic link; links are not followed',
  outside: 'lies outside the step\'s working directory and the run\'s directory',
  notFile: 'is not a file',
  notFolder: 'is not a folder',
  unreadable: 'cannot be read',
});
export const PIPELINE_FILE_GONE = Object.freeze({
  changed: 'changed after it was handed on',
  removed: 'was removed after it was handed on',
  unreadable: 'could not be read to the end',
});

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The run's own directory: `<data>/pipelines/runs/<run>`. */
export function pipelineRunDir(dataDir, runId) {
  if (!text(dataDir)) throw new Error('pipelineRunDir needs the data directory');
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) throw new Error(`not a run id: ${JSON.stringify(runId)}`);
  return path.join(dataDir, 'pipelines', 'runs', runId);
}

/** A network, device or drive-relative path, told by its text alone. */
export function notLocalPath(value) {
  const raw = typeof value === 'string' ? value : '';
  return raw.includes('\0') || /^[\\/]{2}/.test(raw) || /^[A-Za-z]:(?![\\/])/.test(raw);
}

const insideOf = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
const extensionOf = (name) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};
const realRoots = (roots) => roots.flatMap((root) => {
  if (!text(root)) return [];
  try {
    return [fs.realpathSync.native(root)];
  } catch {
    return [];
  }
});

export function readRange(realPath, offset, length) {
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(realPath, 'r');
  try {
    const read = fs.readSync(fd, buffer, 0, length, offset);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

const sniff = (realPath) => readRange(realPath, 0, SNIFF_BYTES);

/**
 * A file's media type and length from its head (and, for some audio, one
 * more small read): `{ mime, width, height, seconds }`; what is not known is
 * null. Images first, then the magic bytes, then audio, then plain text.
 * A sniffer that throws on a malformed head counts as one that found nothing.
 */
const quietly = (sniffer) => {
  try {
    return sniffer();
  } catch {
    return null;
  }
};

export function measureHead(head, { size = head.length, readAt = null } = {}) {
  const image = quietly(() => readImageHeader(head));
  const audio = image ? null : quietly(() => sniffAudio(head, { size, readAt }));
  const mime = image?.mime || quietly(() => sniffMimeType(head)) || audio?.mime || quietly(() => sniffText(head, { truncated: size > head.length })) || null;
  return {
    mime,
    width: image?.width ?? null,
    height: image?.height ?? null,
    seconds: audio && audio.mime === mime ? (audio.seconds ?? null) : null,
  };
}

/**
 * A ref's path looked at with small reads only: `{ ok: true, path, bytes,
 * mtimeMs, mime, width, height, seconds }` for a file, `{ ok: true, path, files,
 * extensions, mtimeMs }` for a folder, or `{ ok: false, code }` (a key of
 * PIPELINE_FILE_REFUSALS). `roots` are the directories it may lie in; a
 * relative path is read from the first.
 */
export function inspectFile(filePath, { roots = [], folder = false } = {}) {
  const raw = text(filePath);
  const base = text(roots[0]);
  // By the text alone, before any file system call: no network or device
  // path (`\\host\share`, `\\?\`, `\\.\`, `//host`), no drive-relative one (`C:x`).
  if (notLocalPath(raw)) return { ok: false, code: 'notLocal' };
  if (!raw || (!path.isAbsolute(raw) && !base)) return { ok: false, code: 'relative' };
  const resolved = path.resolve(base || '/', raw);
  if (notLocalPath(resolved)) return { ok: false, code: 'notLocal' };
  // Inside a root by its name first; the real path is checked again below.
  const named = roots.map(text).filter((root) => root && !notLocalPath(root)).map((root) => path.resolve(root));
  const realNamed = realRoots(named);
  if (![...named, ...realNamed].some((root) => insideOf(root, resolved))) return { ok: false, code: 'outside' };
  let link;
  try {
    link = fs.lstatSync(resolved);
  } catch {
    return { ok: false, code: 'missing' };
  }
  if (link.isSymbolicLink()) return { ok: false, code: 'symlink' };
  let real;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    return { ok: false, code: 'missing' };
  }
  if (!realNamed.some((root) => insideOf(root, real))) return { ok: false, code: 'outside' };
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { ok: false, code: 'missing' };
  }
  const mtimeMs = Math.trunc(stat.mtimeMs);
  if (folder) {
    if (!stat.isDirectory()) return { ok: false, code: 'notFolder' };
    let entries;
    try {
      entries = fs.readdirSync(real, { withFileTypes: true }).filter((entry) => entry.isFile());
    } catch {
      return { ok: false, code: 'unreadable' };
    }
    const extensions = [...new Set(entries.map((entry) => extensionOf(entry.name)).filter(Boolean))].sort();
    return { ok: true, path: real, files: entries.length, extensions, mtimeMs };
  }
  if (!stat.isFile()) return { ok: false, code: 'notFile' };
  let head;
  try {
    head = sniff(real);
  } catch {
    return { ok: false, code: 'unreadable' };
  }
  const measured = measureHead(head, { size: stat.size, readAt: (offset, length) => readRange(real, offset, length) });
  return { ok: true, path: real, bytes: stat.size, mtimeMs, ...measured };
}

/**
 * A file ref with what the relay measured taken from its registry row, never
 * from the ref's claims: path, fileId, bytes, mime, width, height, files and
 * sha256; a field the row has none of is dropped, and so are a folder's
 * claimed extensions. A length the relay measured (audio headers) wins; a
 * claimed `seconds` stays where the row has none.
 */
export function fileRefFromRow(ref, row) {
  const out = { ...ref, path: row.path, fileId: row.id };
  delete out.extensions;
  for (const field of ['bytes', 'mime', 'width', 'height', 'files', 'sha256', 'seconds']) {
    // A stored length of 0 is no measurement: the claimed one stays.
    if (row[field] !== null && row[field] !== undefined && !(field === 'seconds' && !(row[field] > 0))) out[field] = row[field];
    else if (field !== 'seconds') delete out[field];
  }
  return out;
}

// A port's limits on what the registry measures: each fails closed where the row has none.
const MEASURED_LIMITS = Object.freeze({ maxBytes: 'bytes', mime: 'mime', minWidth: 'width', maxWidth: 'width', minHeight: 'height', maxHeight: 'height', minFiles: 'files' });
const MEASURED_WORDS = Object.freeze({ bytes: 'size', mime: 'media type', width: 'width', height: 'height', files: 'number of files' });

/**
 * A link on the way from a root to the file: its real path is not the named
 * path under that root's real path (inspectFile looks at the last part only).
 */
function linkOnTheWay(resolved, real, roots) {
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (const root of roots.map(text).filter((entry) => entry && !notLocalPath(entry)).map((entry) => path.resolve(entry))) {
    let realRoot;
    try {
      realRoot = fs.realpathSync.native(root);
    } catch {
      continue;
    }
    for (const named of [root, realRoot]) {
      if (insideOf(named, resolved) && same(path.join(realRoot, path.relative(named, resolved)), real)) return false;
    }
  }
  return true;
}

/** The file type of a port (`image`, `folder`, ...) and whether it is a list of them, or null. */
function fileTypeOf(port) {
  if (FILE_REF_TYPES.includes(port?.type)) return { type: port.type, list: false };
  if (port?.type === 'list') {
    const item = listItemPort(port);
    if (FILE_REF_TYPES.includes(item?.type)) return { type: item.type, list: true };
  }
  return null;
}

/**
 * @param {object} options
 * @param {object} options.db            better-sqlite3 database with migration 0067
 * @param {string} options.dataDir       the relay's data directory (run directories lie under it)
 * @param {string|Function} [options.selfRelayId]  this relay's id: refs naming it are local
 * @param {Function} [options.selfName]  () => this relay's own name: refs naming it are local too
 * @param {Function} [options.now]       () => ISO time
 * @param {Function} [options.randomId]  () => a new row id
 * @param {number} [options.hashParallel] files hashed at a time (HASH_PARALLEL)
 * @param {number} [options.hashChunk]   bytes per read while hashing (the stream's default)
 */
export function createPipelineFiles({
  db,
  dataDir,
  selfRelayId = '',
  selfName = () => '',
  now = () => new Date().toISOString(),
  randomId = () => `pf_${crypto.randomBytes(12).toString('base64url')}`,
  hashParallel = HASH_PARALLEL,
  hashChunk,
  logger = console,
} = {}) {
  const repo = createPipelineFileRepository(db);
  const queue = [];
  const queued = new Set();
  const streams = new Set();
  const waiters = new Map();
  let active = 0;
  let closed = false;

  const self = () => text(typeof selfRelayId === 'function' ? selfRelayId() : selfRelayId);
  // This relay by its id or its own name (a paired relay names it so in the refs it hands back).
  const isLocal = (relay) => {
    const id = text(relay);
    const name = text(selfName()).toLowerCase();
    return !id || id === 'self' || id === 'this' || (!!self() && id === self()) || (!!name && id.toLowerCase() === name);
  };

  function settle(id) {
    const list = waiters.get(id);
    if (!list) return;
    waiters.delete(id);
    const row = repo.fileById(id);
    for (const resolve of list) resolve(row);
  }

  function markGone(id, reason) {
    repo.updateFile(id, { state: 'gone', error: PIPELINE_FILE_GONE[reason] || reason }, now());
  }

  /** The file still is what was registered: same size and mtime, no link. */
  function unchanged(row) {
    try {
      const link = fs.lstatSync(row.path);
      if (link.isSymbolicLink()) return 'changed';
      return link.size === row.bytes && Math.trunc(link.mtimeMs) === row.mtime_ms ? '' : 'changed';
    } catch {
      return 'removed';
    }
  }

  function hashRow(id) {
    return new Promise((resolve) => {
      const row = repo.fileById(id);
      if (!row || row.state !== 'hashing') return resolve();
      const before = unchanged(row);
      if (before) {
        markGone(id, before);
        return resolve();
      }
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(row.path, hashChunk ? { highWaterMark: hashChunk } : undefined);
      streams.add(stream);
      // Done once the file is closed again (so no more than hashParallel are
      // ever open); a stream that close() destroyed has no 'end'.
      let reason = 'unreadable';
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', (error) => { reason = error?.code === 'ENOENT' ? 'removed' : 'unreadable'; });
      stream.on('end', () => { reason = ''; });
      stream.on('close', () => {
        streams.delete(stream);
        if (closed) return resolve();
        const after = reason || unchanged(row);
        if (after) markGone(id, after);
        else repo.updateFile(id, { state: 'ready', sha256: hash.digest('hex') }, now());
        resolve();
      });
    });
  }

  function pump() {
    while (!closed && active < hashParallel && queue.length) {
      const id = queue.shift();
      queued.delete(id);
      active += 1;
      hashRow(id)
        .catch((error) => {
          try {
            logger?.warn?.(`[pipelines] hashing a file failed: ${String(error?.code || error?.name || 'error')}`);
          } catch {}
          try { markGone(id, 'unreadable'); } catch {}
        })
        .finally(() => {
          active -= 1;
          settle(id);
          pump();
        });
    }
  }

  function enqueue(id) {
    if (closed || queued.has(id)) return;
    queued.add(id);
    queue.push(id);
    pump();
  }

  /**
   * Looks at the file refs among a step's outputs before the result is taken.
   * `ports` are the step's output ports ([{ name, type, ... }]); `outputs`
   * maps their names to values. Answers `{ outputs, problems }`: the outputs
   * with each local ref filled in (path made real, bytes, mime, width,
   * height, files, extensions, fileId), or problems ([{ code:
   * 'file_refused', port, idx, message }]) and nothing registered.
   */
  function beforeResult({ runId, stepId, cwd = '', ports = [], outputs = {} } = {}) {
    if (!isMap(outputs)) return { outputs, problems: [] };
    const roots = [text(cwd), text(dataDir) ? pipelineRunDir(dataDir, runId) : ''];
    const problems = [];
    const rows = [];
    const filled = { ...outputs };
    for (const port of Array.isArray(ports) ? ports : []) {
      const kind = fileTypeOf(port);
      if (!kind || !Object.hasOwn(outputs, port.name)) continue;
      const value = outputs[port.name];
      if (kind.list && !Array.isArray(value)) continue;
      const refs = kind.list ? [...value] : [value];
      const itemPort = kind.list ? listItemPort(port) : port;
      refs.forEach((ref, idx) => {
        if (!isMap(ref) || typeof ref.path !== 'string' || !isLocal(ref.relay)) return;
        const where = kind.list ? `${port.name} item ${idx + 1}` : port.name;
        // Each ref goes on with its row's values only, checked against its port on them.
        const take = (row) => {
          const checked = checkFileRef(ref, itemPort, { runId, at: `output ${where}`, row });
          for (const problem of checked.problems) problems.push({ ...problem, port: port.name, idx });
          return checked.ref;
        };
        // A ref an earlier step of the run's tree registered is handed on (a join's outputs).
        const known = typeof ref.fileId === 'string' ? repo.fileById(ref.fileId) : null;
        if (known && sameRoot(known.run_id, runId) && known.path === ref.path) {
          refs[idx] = take(null);
          return;
        }
        const seen = inspectFile(ref.path, { roots, folder: kind.type === 'folder' });
        if (!seen.ok) {
          problems.push({ code: 'file_refused', port: port.name, idx, message: `${where}: ${ref.path} ${PIPELINE_FILE_REFUSALS[seen.code]}` });
          return;
        }
        const id = randomId();
        const folder = kind.type === 'folder';
        const row = {
          id, run_id: runId, step_id: stepId, port: port.name, idx, relay: '', path: seen.path, kind: kind.type,
          bytes: folder ? null : seen.bytes, sha256: null, mime: folder ? null : seen.mime,
          width: folder ? null : seen.width, height: folder ? null : seen.height, seconds: folder ? null : (seen.seconds ?? null),
          files: folder ? seen.files : null, mtime_ms: seen.mtimeMs, state: folder ? 'ready' : 'hashing', error: null,
        };
        rows.push(row);
        refs[idx] = folder ? { ...take(row), extensions: seen.extensions } : take(row);
      });
      filled[port.name] = kind.list ? refs : refs[0];
    }
    if (problems.length) return { outputs, problems };
    const at = now();
    repo.transaction(() => {
      for (const row of rows) {
        repo.deleteFileByKey(row.step_id, row.port, row.idx);
        repo.insertFile({ ...row, created_at: at, updated_at: at });
      }
    });
    for (const row of rows) if (row.state === 'hashing') enqueue(row.id);
    return { outputs: filled, problems };
  }

  /**
   * A local file ref checked against its port on its registry row's values,
   * never the ref's claims (fileRefFromRow): `{ ref, problems }`. No row of
   * the run's call tree at the ref's path is `file_unknown`; a limit on a
   * value the row has none of is `file_unmeasured`; then the port's own
   * check. `row` is a row being written, taken as it is.
   */
  function checkFileRef(ref, port, { runId = '', at = '', row = null } = {}) {
    const known = row || (isMap(ref) && typeof ref.fileId === 'string' ? repo.fileById(ref.fileId) : null);
    const where = at ? `${at}: ` : '';
    if (!known || (!row && !(sameRoot(known.run_id, runId) && known.path === ref.path))) {
      return { ref, problems: [{ code: 'file_unknown', message: `${where}${text(ref?.path) || 'the file'} is not a file this run's tree registered` }] };
    }
    const out = fileRefFromRow(ref, known);
    const limits = portConstraints(port);
    const lacking = [...new Set(Object.entries(MEASURED_LIMITS).filter(([limit, field]) => limits[limit] !== undefined && (known[field] ?? null) === null).map(([, field]) => MEASURED_WORDS[field]))];
    if (lacking.length) return { ref: out, problems: [{ code: 'file_unmeasured', message: `${where}its ${lacking.join(' and ')} ${lacking.length > 1 ? 'are' : 'is'} not known to this relay` }] };
    return { ref: out, problems: checkPortValue(port, out, { at }) };
  }

  /** The row once its hash is known (or it turned gone); null for an unknown id. */
  function whenReady(id) {
    const row = repo.fileById(id);
    if (!row || row.state !== 'hashing' || closed) return Promise.resolve(row);
    return new Promise((resolve) => {
      const list = waiters.get(id) || [];
      list.push(resolve);
      waiters.set(id, list);
      enqueue(id);
    });
  }

  /**
   * A registered file for a consumer, now: `{ ok: true, row }` while it is
   * ready and unchanged; else `{ ok: false, code, row }` with code `unknown`
   * (row null), `hashing` or `gone` (a ready file found changed turns gone
   * here).
   */
  function fileForUse(id) {
    const row = repo.fileById(text(id));
    if (!row) return { ok: false, code: 'unknown', row: null };
    if (row.state === 'hashing') return { ok: false, code: 'hashing', row };
    if (row.state === 'gone') return { ok: false, code: 'gone', error: row.error, row };
    if (row.kind !== 'folder') {
      const change = unchanged(row);
      if (change) {
        markGone(row.id, change);
        return { ok: false, code: 'gone', error: PIPELINE_FILE_GONE[change], row: repo.fileById(row.id) };
      }
    }
    return { ok: true, row };
  }

  /** At boot: hash again what the last process left in `hashing`. Answers how many. */
  function resume() {
    const rows = repo.hashingFiles();
    for (const row of rows) enqueue(row.id);
    return rows.length;
  }

  function close() {
    closed = true;
    queue.length = 0;
    queued.clear();
    for (const stream of streams) stream.destroy();
    streams.clear();
    for (const id of [...waiters.keys()]) settle(id);
  }

  // ─── Run inputs and the call tree ─────────────────────────────────────────

  let rootSql = null;
  /** The root of a run's call tree: its root_run_id, else the run itself (also a run with no row). */
  function rootOf(runId) {
    const id = text(runId);
    if (!id) return '';
    try {
      rootSql ??= db.prepare('SELECT COALESCE(root_run_id, id) AS root FROM pipeline_runs WHERE id = ?');
      return text(rootSql.get(id)?.root) || id;
    } catch {
      return id;
    }
  }
  /** Two runs of one call tree: a parent's file is read in its child runs and theirs in it. */
  const sameRoot = (a, b) => !!text(a) && !!text(b) && (a === b || rootOf(a) === rootOf(b));

  /**
   * A file ref no step handed on (a run input) registered for the step that
   * reads it, by the same rules as a step's output: `{ ok: true, id }` (the
   * row hashing, or the one from before while the file is unchanged) or `{
   * ok: false, code }` (a key of PIPELINE_FILE_REFUSALS). `roots`: the
   * step's working directory and the run's directory.
   */
  function registerInput({ runId, stepId, name, idx = 0, path: filePath, roots = [] } = {}) {
    const seen = inspectInput(filePath, roots);
    if (!seen.ok) return seen;
    const step = text(stepId) || text(runId);
    const port = `input:${text(name)}`;
    const known = repo.fileByKey(step, port, idx);
    if (known && known.run_id === runId && known.path === seen.path && known.bytes === seen.bytes && known.mtime_ms === seen.mtimeMs && known.state !== 'gone') return { ok: true, id: known.id };
    const id = randomId();
    const at = now();
    const kind = text(seen.mime).startsWith('image/') ? 'image' : 'file';
    repo.transaction(() => {
      repo.deleteFileByKey(step, port, idx);
      repo.insertFile({
        id, run_id: runId, step_id: step, port, idx, relay: '', path: seen.path, kind, bytes: seen.bytes, sha256: null, mime: seen.mime,
        width: seen.width, height: seen.height, seconds: seen.seconds ?? null, files: null, mtime_ms: seen.mtimeMs, state: 'hashing', error: null, created_at: at, updated_at: at,
      });
    });
    enqueue(id);
    return { ok: true, id };
  }

  /**
   * A run input's path (a file, or a folder with `folder`) looked at inside
   * `roots` as inspectFile does, by its text first and its real path last; a
   * link on the way (inside a root by its name only) is `symlink`.
   */
  function inspectInput(filePath, roots = [], { folder = false } = {}) {
    const seen = inspectFile(filePath, { roots, folder });
    const named = notLocalPath(text(filePath)) ? '' : path.resolve(text(roots[0]) || '/', text(filePath));
    // Inside a root by its name, outside by its real path: a link on the way took it out.
    if (!seen.ok && seen.code === 'outside' && named && roots.map(text).some((root) => root && !notLocalPath(root) && insideOf(path.resolve(root), named))) return { ok: false, code: 'symlink' };
    if (!seen.ok) return seen;
    if (linkOnTheWay(named, seen.path, roots)) return { ok: false, code: 'symlink' };
    return seen;
  }

  /**
   * A file ref as this relay measures it before a step registers it (a run's
   * start, a step's inputs), read inside `roots` only, as inspectInput reads
   * it: null for another relay's ref (its claims stay); `{ ok: true, bytes,
   * mime, width, height }` from the file; else `{ ok: false, code, message }`
   * (a key of PIPELINE_FILE_REFUSALS): `relative` and `outside` are for the
   * step to place, in its own working directory.
   */
  function measureRef(ref, { roots = [] } = {}) {
    if (!isMap(ref) || !isLocal(ref.relay)) return null;
    const raw = text(ref.path);
    const refused = (code) => ({ ok: false, code, message: PIPELINE_FILE_REFUSALS[code] });
    if (notLocalPath(raw)) return refused('notLocal');
    if (!path.isAbsolute(raw)) return refused('relative');
    const seen = inspectInput(path.resolve(raw), roots);
    if (!seen.ok) return refused(seen.code);
    return { ok: true, bytes: seen.bytes, mime: seen.mime, width: seen.width, height: seen.height, seconds: seen.seconds ?? null };
  }

  return { beforeResult, checkFileRef, whenReady, fileForUse, resume, close, isLocal, repo, rootOf, sameRoot, registerInput, inspectInput, measureRef };
}

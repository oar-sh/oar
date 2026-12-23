'use strict';

// A pipeline file where a step runs. A step that needs a file or an
// image of its run gets a local path for it:
//   - a file this relay registered is used where it lies, once its
//     sha256 is known and while it is unchanged;
//   - a file on another relay is fetched: its size and sha256 first
//     (file-stat), then its bytes (file-content) into the run's `in/`
//     directory, hashed while they arrive. A sha256 that does not match
//     drops the copy (`changed`); a match is kept, registered on the run's
//     home relay as a ready file, and used again by every later step of the
//     run that needs the same file.
// On a relay that runs a step of another relay's run (`home` named), copies
// go to `<data>/pipelines/peer-runs/<hash(home)>/<run>/in/` and are kept in
// the copies table only; the home relay holds the registry.
//
// The other side: `peerStat` and `peerOpen` answer the two peer routes for a
// paired relay whose pairing this relay gives full permission (the route
// checks the pairing, server/routes/remote-relay-routes.mjs). A registered
// file is named by its id and only for a run that relay works on; an
// unregistered one by its path, only inside what this relay keeps for that
// relay's run (its peer-runs directory, the working directories of its steps
// here). Every not-found case answers the same 404; a symlink is never
// followed; the file is checked again on open.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readImageHeader } from '../../shared/image-header.mjs';
import { OPENAI_IMAGE_LIMITS } from '../../shared/openai-image-options.mjs';
import { REMOTE_RELAY_PIPELINE_FILE_PATHS } from '../../shared/remote-relay-contract.mjs';
import { listItemPort } from '../../shared/pipeline-ports.mjs';
import { IMAGE_INPUT_EDGE_MAX, IMAGE_INPUT_PIXELS_MAX } from './image-input-paths.mjs';
import { SNIFF_BYTES, inspectFile, measureHead, pipelineRunDir, readRange } from './pipeline-files.mjs';

export const PIPELINE_FILE_COPY_BYTES_MAX = 2 * 1024 ** 3;
// A copy whose bytes stop arriving for this long fails (`stalled`).
export const PIPELINE_FILE_COPY_IDLE_MS = 60_000;
export const PIPELINE_ATTACH_IMAGES_MAX = 4;
export const PIPELINE_ATTACH_IMAGE = Object.freeze({
  mimes: Object.freeze(['image/png', 'image/jpeg', 'image/webp']),
  bytesMax: OPENAI_IMAGE_LIMITS.inputImageBytesMax,
  edgeMax: IMAGE_INPUT_EDGE_MAX,
  pixelsMax: IMAGE_INPUT_PIXELS_MAX,
});
const PROGRESS_EVERY_MS = 1000;
const PEER_HASH_CACHE = 256;
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Why a file could not be had, by code.
export const PIPELINE_FILE_COPY_CODES = Object.freeze({
  unknown: 'is not a file of this run',
  hashing: 'is still being hashed',
  gone: 'changed or was removed after it was handed on',
  folder: 'is a folder; only files are copied',
  too_large: 'is larger than a copy may be',
  relay_unknown: 'lies on a relay this one is not paired with',
  relay_forbidden: 'lies on a relay that does not give this one full permission',
  relay_unreachable: 'lies on a relay that cannot be reached right now',
  changed: 'changed while it was copied',
  stalled: 'stopped arriving from its relay',
  unwritable: 'could not be written on this relay',
  not_image: 'is not a PNG, JPEG or WebP image',
  image_too_large: 'is larger than an image a model may take',
  too_many: `is past the ${PIPELINE_ATTACH_IMAGES_MAX} images a step may take`,
  // A file ref no step handed on (a run input), read where it lies only inside the step's roots.
  outside: 'lies outside the step\'s working directory and the run\'s directory',
  not_local: 'is a network, device or drive-relative path; only local paths are read',
  symlink: 'is a symbolic link or lies behind one; links are not followed',
  missing: 'does not exist',
  not_folder: 'is not a folder',
  unreadable: 'cannot be read',
  // A paired relay serves by path only the files in its script steps' working directories for the run.
  paired_not_served: 'is not served by its paired relay: a run input there is not fetched (it serves only what its steps of this run wrote), or the file is no longer there',
});
// inspectFile's refusals as copy codes.
const INPUT_CODES = Object.freeze({ notLocal: 'not_local', symlink: 'symlink', outside: 'outside', relative: 'outside', missing: 'missing', notFile: 'folder', notFolder: 'not_folder', unreadable: 'unreadable' });

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256Of = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const refusal = (code, extra = '') => ({ ok: false, code, message: `${extra ? `${extra} ` : ''}${PIPELINE_FILE_COPY_CODES[code]}` });
// A placed file's values as this relay measured them (localPathFor), in a registry row's shape; the count of files and the length are not measured here.
const measuredRow = (got) => ({
  id: got.fileId || null, path: got.path, bytes: got.bytes, sha256: got.sha256, mime: got.mime ?? null, width: got.width ?? null, height: got.height ?? null, files: null, seconds: null,
});
// A ref that goes on with those values: no file id where this relay has none for it.
const measuredRef = ({ fileId, ...ref }) => (fileId ? { ...ref, fileId } : ref);

/** `copying 3 files, 12.5 MB`: the wait text of a step while its files arrive. */
export function pipelineCopyWaitText(count, bytes) {
  const mb = Math.round((Number(bytes) || 0) / 1e5) / 10;
  return `copying ${count} file${count === 1 ? '' : 's'}, ${mb} MB`;
}

/** What a relay keeps for another relay's run: `<data>/pipelines/peer-runs/<hash(home)>/<run>`. */
export function pipelinePeerRunDir(dataDir, home, runId) {
  if (!text(dataDir) || !text(home)) throw new Error('pipelinePeerRunDir needs the data directory and the home relay');
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) throw new Error(`not a run id: ${JSON.stringify(runId)}`);
  return path.join(dataDir, 'pipelines', 'peer-runs', sha256Of(text(home)).slice(0, 16), runId);
}

const kindOfMime = (mime) => {
  const type = text(mime).split('/')[0];
  if (type === 'image' || type === 'audio' || type === 'video') return type;
  return text(mime).startsWith('model/') ? 'model3d' : 'file';
};

function imagePortOf(port) {
  if (port?.type === 'image') return { list: false };
  if (port?.type === 'list' && listItemPort(port)?.type === 'image') return { list: true };
  return null;
}

async function hashFile(filePath, { onChunk } = {}) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
    bytes += chunk.length;
    onChunk?.(bytes);
  }
  return { sha256: hash.digest('hex'), bytes };
}

const STALLED = Symbol('stalled');
// The iterator's next item, or STALLED when none came within `ms`. A later
// answer of an abandoned read settles nothing (no unhandled rejection).
function nextWithin(iterator, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(STALLED), ms);
    Promise.resolve().then(() => iterator.next()).then((item) => {
      clearTimeout(timer);
      resolve(item);
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

// The write stream drained, failed or closed: true; false when none of it came within `ms`.
function drainedWithin(out, ms) {
  return new Promise((resolve) => {
    const done = (value) => () => {
      clearTimeout(timer);
      for (const [name, fn] of listeners) out.off(name, fn);
      resolve(value);
    };
    const listeners = [['drain', done(true)], ['error', done(true)], ['close', done(true)]];
    const timer = setTimeout(done(false), ms);
    for (const [name, fn] of listeners) out.on(name, fn);
  });
}

// Ends (or destroys) the write stream; settles once its file is closed.
function closeWrite(out, destroy) {
  return new Promise((resolve) => {
    if (out.closed) return resolve();
    out.once('close', resolve);
    if (destroy) out.destroy();
    else out.end();
  });
}

function readHead(filePath) {
  const buffer = Buffer.alloc(SNIFF_BYTES);
  const fd = fs.openSync(filePath, 'r');
  try {
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, SNIFF_BYTES, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** A remote relay's refusal as a copy code. */
function remoteCode(error) {
  const status = Number(error?.status) || 0;
  const code = text(error?.detail) || text(error?.remoteBody?.code);
  if (status === 404) return 'gone';
  if (status === 409) return code === 'folder' ? 'folder' : 'changed';
  if (status === 401 || status === 403) return 'relay_forbidden';
  if (status === 413) return 'too_large';
  return 'relay_unreachable';
}

/**
 * @param {object} options
 * @param {object} options.files        createPipelineFiles(): the registry of this relay
 * @param {string} options.dataDir      the relay's data directory
 * @param {object} [options.client]     the remote relay client (`request`, with `raw`)
 * @param {object} [options.registry]   the remote relay registry (`get`, `list`)
 * @param {Function} [options.runTouches]  ({ runId, relayId }) => true when that relay runs a step of the run (default: none)
 * @param {Function} [options.ticketCwds]  ({ caller, runId }) => the working directories of that relay's steps here
 * @param {Function} [options.ticketFiles] ({ caller, runId }) => the files its steps with no working directory of their own named
 * @param {object} [options.limits]     { bytesMax, idleMs: how long a copy waits for the next bytes }
 * @param {Function} [options.openWrite] (path) => a write stream for a copy's `.part` file
 */
export function createPipelineFileCopy({
  files,
  dataDir,
  client = null,
  registry = null,
  runTouches = () => false,
  ticketCwds = () => [],
  ticketFiles = () => [],
  limits = {},
  openWrite = (filePath) => fs.createWriteStream(filePath),
  now = () => new Date().toISOString(),
  randomId = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('base64url')}`,
  clock = () => Date.now(),
  logger = console,
} = {}) {
  const repo = files.repo;
  const bytesMax = Number.isInteger(limits.bytesMax) && limits.bytesMax > 0 ? limits.bytesMax : PIPELINE_FILE_COPY_BYTES_MAX;
  const idleMs = Number.isInteger(limits.idleMs) && limits.idleMs > 0 ? limits.idleMs : PIPELINE_FILE_COPY_IDLE_MS;
  const running = new Map();
  const peerHashes = new Map();

  /**
   * The body's chunks into `part`, each first through `take` (false stops
   * the copy: more bytes than named). Answers `{ failure }` once the file is
   * closed: '' when the body ended, `stalled` when no bytes came (or could
   * be written) for idleMs, `unwritable` when the write failed (a full disk,
   * a locked file). A read error of the body is thrown.
   */
  async function writeBody(body, part, controller, take) {
    const out = openWrite(part);
    let writeError = null;
    let stopping = false;
    // A write failed (a full disk, a locked file); the errors of a stream stopped here count not.
    out.on('error', (error) => {
      if (!stopping) writeError ??= error;
    });
    const iterator = body[Symbol.asyncIterator]();
    let failure = '';
    let ended = false;
    try {
      while (!writeError) {
        const item = await nextWithin(iterator, idleMs);
        if (item === STALLED) {
          failure = 'stalled';
          break;
        }
        if (item.done) {
          ended = true;
          break;
        }
        if (!take(item.value)) break;
        if (!out.write(item.value) && !writeError && !(await drainedWithin(out, idleMs))) failure = 'stalled';
        if (failure) break;
      }
    } finally {
      if (!ended) {
        // The read given up: the request aborted and its body destroyed.
        controller.abort();
        try { body.destroy?.(); } catch {}
        Promise.resolve().then(() => iterator.return?.()).catch(() => {});
      }
      stopping = !ended || !!writeError;
      await closeWrite(out, stopping);
    }
    return { failure: writeError ? 'unwritable' : failure };
  }

  function relayEntry(id) {
    const key = text(id);
    if (!key || !registry) return null;
    try {
      return registry.get?.(key) || (registry.list?.() || []).find((entry) => entry.relayId === key || text(entry.name).toLowerCase() === key.toLowerCase()) || null;
    } catch {
      return null;
    }
  }

  function described(row, extra = {}) {
    return {
      ok: true, path: row.path, fileId: row.id, bytes: row.bytes, sha256: row.sha256, mime: row.mime,
      ...(row.width !== null ? { width: row.width } : {}), ...(row.height !== null ? { height: row.height } : {}), copied: false, ...extra,
    };
  }

  /** A file of this relay's own registry. */
  async function registered(ref, runId, wait, { stepId = '', roots = null, input = null } = {}) {
    const id = text(ref.fileId);
    let row = id ? repo.fileById(id) : repo.fileByPath(runId, '', text(ref.path)) || repo.fileByPathInRoot(files.rootOf(runId), '', text(ref.path));
    if (!row && !id && Array.isArray(roots) && isMap(input)) {
      const made = registerInput(ref, runId, stepId, roots, input);
      if (!made.ok) return made;
      row = repo.fileById(made.id);
    }
    if (!row || !files.sameRoot(row.run_id, runId)) return refusal('unknown');
    if (row.kind === 'folder') return refusal('folder');
    if (row.state === 'hashing') {
      if (!wait) return refusal('hashing');
      row = await files.whenReady(row.id);
    }
    const use = files.fileForUse(row?.id);
    if (!use.ok) return refusal(use.code === 'hashing' ? 'hashing' : use.code === 'unknown' ? 'unknown' : 'gone');
    return described(use.row);
  }

  /**
   * A path another relay names for its run, inspected inside what this relay keeps for it: the run
   * directory, its scripts' own working directories, and else only a file one of its scripts with no
   * working directory of its own named in its result (its real path, no link on the way).
   */
  function ticketInspect(filePath, relayId, runId) {
    const roots = [pipelinePeerRunDir(dataDir, relayId, runId), ...(ticketCwds({ caller: relayId, runId }) || [])];
    const seen = inspectFile(filePath, { roots });
    if (seen.ok || seen.code === 'notFile' || !path.isAbsolute(filePath)) return { seen, roots };
    if (!(ticketFiles({ caller: relayId, runId }) || []).includes(filePath)) return { seen, roots };
    const one = [path.dirname(filePath)];
    const again = inspectFile(filePath, { roots: one });
    return again.ok && again.path === filePath ? { seen: again, roots: one } : { seen, roots };
  }

  /** A file of this relay outside the registry: what this relay keeps for another relay's run. */
  async function ticketLocal(ref, runId, home) {
    const { seen } = ticketInspect(text(ref.path), home, runId);
    if (!seen.ok) return refusal(seen.code === 'notFile' ? 'folder' : 'unknown');
    const { sha256 } = await hashFile(seen.path);
    return {
      ok: true, path: seen.path, fileId: text(ref.fileId) || null, bytes: seen.bytes, sha256, mime: seen.mime,
      ...(seen.width !== null ? { width: seen.width } : {}), ...(seen.height !== null ? { height: seen.height } : {}),
      ...(Number.isFinite(seen.seconds) ? { seconds: seen.seconds } : {}), copied: false,
    };
  }

  /** The copy is still what it was: a regular file of the recorded size and hash. */
  async function keptCopy(localPath, bytes, sha256) {
    try {
      const link = fs.lstatSync(localPath);
      if (!link.isFile() || link.size !== bytes) return false;
      return (await hashFile(localPath)).sha256 === sha256;
    } catch {
      return false;
    }
  }

  async function fetchCopy({ entry, runId, stepId, key, home, sourceRelay, query, onProgress }) {
    let stat;
    try {
      stat = await client.request(entry, 'POST', REMOTE_RELAY_PIPELINE_FILE_PATHS.stat, { body: { run: runId, ...query } });
    } catch (error) {
      return refusal(remoteCode(error));
    }
    const bytes = Number(stat?.bytes);
    const sha256 = text(stat?.sha256).toLowerCase();
    if (!Number.isInteger(bytes) || bytes < 0 || !/^[0-9a-f]{64}$/.test(sha256)) return refusal('relay_unreachable');
    if (bytes > bytesMax) return refusal('too_large');
    const dir = path.join(home ? pipelinePeerRunDir(dataDir, home, runId) : pipelineRunDir(dataDir, runId), 'in');
    const base = path.basename(text(query.path) || text(stat.name) || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(-80) || 'file';
    const target = path.join(dir, `${sha256.slice(0, 16)}-${base}`);
    const at = now();
    const existing = repo.copyOf(runId, key);
    const copyId = existing?.id || randomId('pc');
    const written = { local_path: target, bytes, sha256, state: 'copying', error: null };
    if (existing) repo.updateCopy(copyId, written, at);
    else repo.insertCopy({ id: copyId, run_id: runId, file_id: key, source_relay: sourceRelay, ...written, created_at: at, updated_at: at });

    if (!(await keptCopy(target, bytes, sha256))) {
      // Its own .part: another copy (another key) of the same bytes and name writes the same target.
      const part = `${target}.${copyId}.part`;
      const controller = new AbortController();
      let got = 0;
      let said = 0;
      const hash = crypto.createHash('sha256');
      const dropPart = () => {
        try { fs.rmSync(part, { force: true }); } catch {}
      };
      let failure = '';
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        failure = 'unwritable';
      }
      if (!failure) try {
        const response = await client.request(entry, 'GET', REMOTE_RELAY_PIPELINE_FILE_PATHS.content, { query: { run: runId, ...query, sha256 }, raw: true, signal: controller.signal });
        const out = await writeBody(response.body, part, controller, (chunk) => {
          got += chunk.length;
          if (got > bytes) return false;
          hash.update(chunk);
          if (onProgress && clock() - said >= PROGRESS_EVERY_MS) {
            said = clock();
            try { onProgress({ bytes: got, total: bytes }); } catch {}
          }
          return true;
        });
        failure = out.failure;
        if (!failure && (got !== bytes || hash.digest('hex') !== sha256)) failure = 'changed';
        if (!failure) {
          // A rename refused because the other copy's target is in use still holds when that target is right.
          try { fs.renameSync(part, target); } catch {
            dropPart();
            if (!(await keptCopy(target, bytes, sha256))) failure = 'unwritable';
          }
        }
      } catch (error) {
        failure = remoteCode(error);
      }
      if (failure) {
        dropPart();
        repo.updateCopy(copyId, { state: 'failed', error: failure }, now());
        return refusal(failure);
      }
    }
    repo.updateCopy(copyId, { state: 'done' }, now());
    const head = readHead(target);
    let image = null;
    try { image = readImageHeader(head); } catch { image = null; }
    // A relay running another's step measures its copy itself (its check reads these values), as a registry does.
    const measured = measureHead(head, { size: bytes, readAt: (offset, length) => readRange(target, offset, length) });
    const mime = image?.mime || (home ? measured.mime : text(stat.mime)) || null;
    let fileId = text(query.fileId) || null;
    if (!home) {
      // The home relay registers the copy as a ready file of the run.
      // One row per copy (its port names the copy), made ready again when
      // the file was fetched anew.
      const fields = { bytes, sha256, mime, width: image?.width ?? null, height: image?.height ?? null, seconds: measured.seconds, mtime_ms: Math.trunc(fs.statSync(target).mtimeMs), state: 'ready', error: null };
      const port = `copy:${copyId}:${sha256.slice(0, 16)}`;
      const row = repo.fileByKey(stepId, port, 0) || repo.fileByPath(runId, '', target);
      if (row && row.port === port) {
        fileId = row.id;
        repo.updateFile(fileId, fields, now());
      } else {
        fileId = randomId('pf');
        repo.insertFile({
          id: fileId, run_id: runId, step_id: stepId, port, idx: 0, relay: '', path: target, kind: kindOfMime(mime),
          files: null, ...fields, created_at: now(), updated_at: now(),
        });
      }
    }
    return {
      ok: true, path: target, fileId, bytes, sha256, mime,
      ...(image ? { width: image.width, height: image.height } : {}), copied: true,
    };
  }

  /**
   * A local path for a file ref of a run: `{ ok: true, path, fileId, bytes,
   * sha256, mime, width?, height?, copied }` or `{ ok: false, code, message }`
   * (a key of PIPELINE_FILE_COPY_CODES). `wait: false` answers `hashing`
   * instead of waiting for the hash. `home`: the run's home relay, when this
   * relay runs a step of another relay's run. Never throws.
   */
  async function localPathFor(ref, { runId, stepId = '', wait = true, onProgress = null, home = '', roots = null, input = null } = {}) {
    try {
      if (!isMap(ref) || !RUN_ID_RE.test(text(runId))) return refusal('unknown');
      const fromHome = !!text(home) && !files.isLocal(home);
      const local = files.isLocal(ref.relay);
      if (!fromHome && local) return await registered(ref, runId, wait, { stepId, roots, input });
      if (fromHome && local && !text(ref.fileId)) return await ticketLocal(ref, runId, text(home));
      // Somewhere else: the home's registry by id, or another relay by path.
      const sourceRelay = text(ref.fileId) && fromHome ? text(home) : text(ref.relay);
      const query = text(ref.fileId) && fromHome ? { fileId: text(ref.fileId) } : { path: text(ref.path) };
      if (!query.fileId && !query.path) return refusal('unknown');
      const entry = relayEntry(sourceRelay);
      if (!entry || !client) return refusal('relay_unknown');
      const key = query.fileId || `p_${sha256Of(`${sourceRelay}\n${query.path}`).slice(0, 40)}`;
      const slot = `${runId}|${key}`;
      let pending = running.get(slot);
      if (!pending) {
        pending = fetchCopy({ entry, runId, stepId: text(stepId), key, home: fromHome ? text(home) : '', sourceRelay, query, onProgress })
          .finally(() => running.delete(slot));
        running.set(slot, pending);
      }
      const got = await pending;
      // A paired relay answers 404 for a path outside its steps' folders: a run input there is not served.
      return !got.ok && got.code === 'gone' && query.path ? refusal('paired_not_served') : got;
    } catch (error) {
      try { logger?.warn?.(`[pipelines] a file copy failed: ${String(error?.code || error?.name || 'error')}`); } catch {}
      return refusal('relay_unreachable');
    }
  }

  /**
   * The images among a step's inputs a model may take: `{ images: [{ port,
   * idx, path, fileId, mime, bytes, width, height, sha256 }], refused: [{
   * port, idx, code, message }] }`, at most `max`. Never throws.
   */
  async function attachableImages({ runId, stepId = '', ports = [], inputs = {}, max = PIPELINE_ATTACH_IMAGES_MAX, home = '', onProgress = null, roots = null } = {}) {
    const images = [];
    const refused = [];
    for (const port of Array.isArray(ports) ? ports : []) {
      const kind = imagePortOf(port);
      if (!kind || !isMap(inputs) || inputs[port.name] === undefined || inputs[port.name] === null) continue;
      const value = inputs[port.name];
      const refs = kind.list ? (Array.isArray(value) ? value : []) : [value];
      for (const [idx, ref] of refs.entries()) {
        const where = kind.list ? `${port.name} item ${idx + 1}` : port.name;
        const refuse = (code) => refused.push({ port: port.name, idx, code, message: refusal(code, where).message });
        if (images.length >= max) {
          refused.push({ port: port.name, idx, code: 'too_many', message: `${where} is past the ${max} images a step may take` });
          continue;
        }
        const got = await localPathFor(ref, { runId, stepId, home, onProgress, roots, input: { port: port.name, idx, list: kind.list } });
        if (!got.ok) {
          refused.push({ port: port.name, idx, code: got.code, message: got.input ? got.message : `${where} ${got.message}` });
          continue;
        }
        let header = null;
        try { header = readImageHeader(readHead(got.path)); } catch { header = null; }
        if (!header || !PIPELINE_ATTACH_IMAGE.mimes.includes(header.mime)) {
          refuse('not_image');
          continue;
        }
        const { width, height } = header;
        if (got.bytes > PIPELINE_ATTACH_IMAGE.bytesMax || Math.max(width, height) > PIPELINE_ATTACH_IMAGE.edgeMax || width * height > PIPELINE_ATTACH_IMAGE.pixelsMax) {
          refuse('image_too_large');
          continue;
        }
        images.push({ port: port.name, idx, path: got.path, fileId: got.fileId, mime: header.mime, bytes: got.bytes, width, height, sha256: got.sha256 });
      }
    }
    return { images, refused };
  }

  /**
   * A step's inputs with each file ref (a `{ relay, path }` map, alone or in
   * a list) at its local path here, with the values this relay measured on
   * it (never the claimed ones), checked against its port among `ports` (a
   * plain file where none is named): `{ ok: true, inputs }` or the first
   * refusal. `home` as for localPathFor (a script ticket of another relay's
   * run). Never throws.
   */
  async function localInputs({ runId, stepId = '', inputs = {}, home = '', onProgress = null, ports = null } = {}) {
    const isRef = (value) => isMap(value) && typeof value.path === 'string' && typeof value.relay === 'string';
    const placed = {};
    for (const [name, value] of Object.entries(isMap(inputs) ? inputs : {})) {
      const list = Array.isArray(value) && value.some(isRef);
      if (!list && !isRef(value)) {
        placed[name] = value;
        continue;
      }
      const out = [];
      for (const [idx, ref] of (list ? value : [value]).entries()) {
        if (!isRef(ref)) {
          out.push(ref);
          continue;
        }
        const where = list ? `${name} item ${idx + 1}` : name;
        const got = await localPathFor(ref, { runId, stepId, home, onProgress });
        if (!got.ok) return refusal(got.code, where);
        // Checked on this relay's own copy (its row: what got measured), against the port that takes it.
        const named = (Array.isArray(ports) ? ports : []).find((port) => isMap(port) && port.name === name) || {};
        const item = list ? listItemPort(named) : named;
        const checked = files.checkFileRef({ ...ref, path: got.path }, item?.type ? item : { type: 'file' }, { runId, at: `input ${where}`, row: measuredRow(got) });
        if (checked.problems.length) return { ok: false, code: checked.problems[0].code, message: checked.problems.map((problem) => problem.message).join('; ') };
        out.push(measuredRef(checked.ref));
      }
      placed[name] = list ? out : out[0];
    }
    return { ok: true, inputs: placed };
  }

  // ─── For a paired relay (the peer routes) ─────────────────────────────────

  const notFound = { status: 404, body: { ok: false, code: 'not_found', error: 'No such file for this run' } };
  const folderAnswer = { status: 409, body: { ok: false, code: 'folder', error: 'That is a folder; only files are copied' } };
  const changedAnswer = { status: 409, body: { ok: false, code: 'changed', error: 'The file changed since it was looked at' } };

  function remember(key, value) {
    peerHashes.delete(key);
    peerHashes.set(key, value);
    while (peerHashes.size > PEER_HASH_CACHE) peerHashes.delete(peerHashes.keys().next().value);
  }

  /** The file a paired relay names, checked now: `{ file }` or `{ answer }`. */
  async function peerFile({ caller, run, fileId, path: filePath }) {
    const relayId = text(caller);
    const runId = text(run);
    if (!relayId || !RUN_ID_RE.test(runId)) return { answer: notFound };
    if (text(fileId)) {
      if (!runTouches({ runId, relayId })) return { answer: notFound };
      let row = repo.fileById(text(fileId));
      if (!row || !files.sameRoot(row.run_id, runId) || row.relay !== '') return { answer: notFound };
      if (row.kind === 'folder') return { answer: folderAnswer };
      if (row.state === 'hashing') row = await files.whenReady(row.id);
      const use = files.fileForUse(row?.id);
      if (!use.ok) return { answer: notFound };
      let real;
      try {
        real = fs.realpathSync.native(use.row.path);
      } catch {
        return { answer: notFound };
      }
      if (real !== use.row.path) return { answer: notFound };
      const link = fs.lstatSync(real);
      return { file: { path: real, bytes: use.row.bytes, sha256: use.row.sha256, mime: use.row.mime, width: use.row.width, height: use.row.height, mtimeMs: use.row.mtime_ms, dev: link.dev, ino: link.ino } };
    }
    let roots;
    let seen;
    try {
      ({ seen, roots } = ticketInspect(text(filePath), relayId, runId));
    } catch {
      return { answer: notFound };
    }
    // notFile: inside what this relay keeps for that run, and no file.
    if (!seen.ok) return { answer: seen.code === 'notFile' ? folderAnswer : notFound };
    const cacheKey = `${relayId}|${runId}|${seen.path}`;
    let hashed = peerHashes.get(cacheKey);
    if (!hashed || hashed.bytes !== seen.bytes || hashed.mtimeMs !== seen.mtimeMs) {
      const { sha256, bytes } = await hashFile(seen.path);
      const after = inspectFile(seen.path, { roots });
      if (!after.ok || after.bytes !== bytes || after.mtimeMs !== seen.mtimeMs) return { answer: changedAnswer };
      hashed = { bytes, mtimeMs: seen.mtimeMs, sha256 };
      remember(cacheKey, hashed);
    }
    const link = fs.lstatSync(seen.path);
    return { file: { path: seen.path, bytes: seen.bytes, sha256: hashed.sha256, mime: seen.mime, width: seen.width, height: seen.height, mtimeMs: seen.mtimeMs, dev: link.dev, ino: link.ino } };
  }

  /** POST file-stat: `{ status, body }`, never throws. */
  async function peerStat({ caller, run, fileId, path: filePath } = {}) {
    try {
      const { file, answer } = await peerFile({ caller, run, fileId, path: filePath });
      if (answer) return answer;
      return {
        status: 200,
        body: {
          ok: true, bytes: file.bytes, sha256: file.sha256, mime: file.mime,
          ...(file.width !== null && file.width !== undefined ? { width: file.width, height: file.height } : {}), mtimeMs: file.mtimeMs,
        },
      };
    } catch {
      return notFound;
    }
  }

  /**
   * GET file-content: `{ status: 200, stream, bytes, mime }` (the file opened
   * and checked again: same device, inode, size and mtime, the hash the
   * caller expects) or `{ status, body }`. Never throws.
   */
  async function peerOpen({ caller, run, fileId, path: filePath, sha256 } = {}) {
    let handle = null;
    try {
      const { file, answer } = await peerFile({ caller, run, fileId, path: filePath });
      if (answer) return answer;
      if (text(sha256).toLowerCase() !== file.sha256) return changedAnswer;
      handle = await fs.promises.open(file.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== file.dev || opened.ino !== file.ino || opened.size !== file.bytes || Math.trunc(opened.mtimeMs) !== file.mtimeMs) {
        await handle.close();
        return changedAnswer;
      }
      const stream = file.bytes > 0 ? handle.createReadStream({ start: 0, end: file.bytes - 1 }) : handle.createReadStream({ start: 0, end: -1 });
      return { status: 200, stream, bytes: file.bytes, mime: file.mime || 'application/octet-stream' };
    } catch {
      if (handle) await handle.close().catch(() => {});
      return notFound;
    }
  }

  /**
   * A run input's file registered for the step that reads it (files.registerInput):
   * `{ ok: true, id }`, or a refusal naming the input, its path and where it may lie.
   */
  function registerInput(ref, runId, stepId, roots, input) {
    const named = text(input.port) || 'input';
    const made = files.registerInput({ runId, stepId, name: named, idx: Number.isInteger(input.idx) ? input.idx : 0, path: text(ref.path), roots });
    return made.ok ? made : inputRefusal(ref, made.code, roots, input);
  }

  /** A run input refused where it lies: its code, naming the input, its path and where it may lie. */
  function inputRefusal(ref, seenCode, roots, input) {
    const named = text(input?.port) || 'input';
    const code = INPUT_CODES[seenCode] || 'outside';
    const where = input?.list ? `${named} item ${(input.idx || 0) + 1}` : named;
    const allowed = roots.map(text).filter(Boolean).join(', ') || 'none';
    return { ok: false, code, input: true, message: `input ${where}: ${text(ref.path) || '(no path)'} ${PIPELINE_FILE_COPY_CODES[code]} (it may lie in: ${allowed})` };
  }

  /**
   * A run input's folder of this relay named by path, inside `roots` only (by the same rules as a
   * file: its text first, then its real path): `{ ok: true, path, files, extensions }` or a refusal.
   */
  function inputFolder(ref, { roots = [], input = null } = {}) {
    const list = Array.isArray(roots) ? roots : [];
    const seen = files.inspectInput(text(ref?.path), list, { folder: true });
    return seen.ok ? seen : inputRefusal(ref, seen.code, list, input);
  }

  return { localPathFor, attachableImages, localInputs, peerStat, peerOpen, inputFolder };
}

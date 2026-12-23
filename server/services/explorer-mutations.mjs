// Filesystem changes made from the explorer: create a folder, rename an
// entry, delete an entry, count what a delete would remove, and write an
// uploaded file. The callers
// (the routes) have already resolved the absolute target inside a browsable
// root; this module only touches the filesystem and turns its errors into
// `{ error, statusCode }` answers the routes can send as they are.
//
// Symbolic links are refused everywhere. The listings skip them, so the user
// never saw one in the explorer, and a rename or delete through a link would
// act on something outside the folder they are looking at.

import fsDefault from 'node:fs';
import pathDefault from 'node:path';

export const DEFAULT_COUNT_CAP = 10000;
// Upload temp files left by a relay that died mid-upload: swept from the
// target folder before the next upload there once this old.
export const STALE_UPLOAD_TEMP_MS = 60 * 60 * 1000;
const UPLOAD_TEMP_PREFIX = '.oar-upload-';
const UPLOAD_TEMP_SUFFIX = '.tmp';
// Windows: an antivirus scanner or the indexer may hold the fresh temp file
// for a moment; the rename into place is tried again after these waits.
const RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400];
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

// A filesystem error's message names the paths it touched (the temp file,
// the server's folders): never shown. Errors of our own carry no code.
function failure(error, fallback, statusCode = 500) {
  const code = String(error?.code || '');
  if (code === 'ENOENT' || code === 'ENOTDIR') return { error: 'Not found', statusCode: 404 };
  if (code === 'EEXIST' || code === 'ENOTEMPTY') return { error: 'That name is already taken', statusCode: 409 };
  if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') return { error: 'Permission denied', statusCode: 403 };
  if (code === 'ENOSPC' || code === 'EDQUOT') return { error: 'Disk full', statusCode: 507 };
  if (code === 'EROFS') return { error: 'Read-only', statusCode: 403 };
  if (code === 'ENAMETOOLONG') return { error: 'Name too long', statusCode: 400 };
  if (code) return { error: fallback, statusCode };
  return { error: error?.message || fallback, statusCode };
}

function lstatOrNull(fs, target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Create `target`; missing parents are created with it. */
export function createDirectory(target, { fs = fsDefault } = {}) {
  try {
    if (lstatOrNull(fs, target)) return { error: 'That name is already taken', statusCode: 409 };
    fs.mkdirSync(target, { recursive: true });
    return { ok: true };
  } catch (error) {
    return failure(error, 'Failed to create the folder');
  }
}

/**
 * Rename `target` to `newName` inside its own parent. A name that differs
 * only in case is allowed: on a case-insensitive filesystem the destination
 * stat finds the source itself, which is not a collision.
 */
export function renameEntry(target, newName, { fs = fsDefault, path = pathDefault } = {}) {
  const destination = path.join(path.dirname(target), newName);
  try {
    const source = lstatOrNull(fs, target);
    if (!source) return { error: 'Not found', statusCode: 404 };
    if (source.isSymbolicLink()) return { error: 'Links cannot be changed here', statusCode: 409 };
    if (destination === target) return { ok: true, path: destination };
    const existing = lstatOrNull(fs, destination);
    const sameEntry = existing && existing.ino === source.ino && existing.dev === source.dev && existing.ino !== 0;
    if (existing && !sameEntry) return { error: 'That name is already taken', statusCode: 409 };
    fs.renameSync(target, destination);
    return { ok: true, path: destination };
  } catch (error) {
    return failure(error, 'Failed to rename');
  }
}

/** Remove `target`; a folder goes with everything inside it. */
export function removeEntry(target, { fs = fsDefault } = {}) {
  try {
    const stat = lstatOrNull(fs, target);
    if (!stat) return { error: 'Not found', statusCode: 404 };
    if (stat.isSymbolicLink()) return { error: 'Links cannot be changed here', statusCode: 409 };
    fs.rmSync(target, { recursive: true, force: false, maxRetries: 2 });
    return { ok: true };
  } catch (error) {
    return failure(error, 'Failed to delete');
  }
}

/**
 * Before an upload reads its body: may a file land at `target`? `{ ok: true }`
 * or the answer to send. An existing folder (or link) is never replaced; an
 * existing file only with `overwrite`, else `{ exists: true }`.
 */
export function checkUploadTarget(target, { overwrite = false, fs = fsDefault, path = pathDefault } = {}) {
  try {
    const parent = lstatOrNull(fs, path.dirname(target));
    if (!parent || !parent.isDirectory()) return { error: 'Not found', statusCode: 404 };
    const existing = lstatOrNull(fs, target);
    if (!existing) return { ok: true };
    if (existing.isSymbolicLink()) return { error: 'Links cannot be changed here', statusCode: 409 };
    if (existing.isDirectory()) return { error: 'A folder has that name', statusCode: 409, directory: true };
    if (!overwrite) return { error: 'That name is already taken', statusCode: 409, exists: true };
    return { ok: true };
  } catch (error) {
    return failure(error, 'Failed to read the folder');
  }
}

/**
 * Remove upload temp files older than STALE_UPLOAD_TEMP_MS from `dir` (only
 * that folder, only our own names). Best effort: errors are ignored.
 */
export function sweepStaleUploadTemps(dir, { fs = fsDefault, path = pathDefault, now = Date.now() } = {}) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(UPLOAD_TEMP_PREFIX) || !name.endsWith(UPLOAD_TEMP_SUFFIX)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || now - stat.mtimeMs < STALE_UPLOAD_TEMP_MS) continue;
      fs.rmSync(file, { force: true });
      removed += 1;
    } catch {}
  }
  return removed;
}

// renameSync, tried again on Windows while something holds the file.
async function renameIntoPlace(fs, from, to, platform, delays) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const retry = platform === 'win32' && RENAME_RETRY_CODES.has(String(error?.code || '')) && attempt < delays.length; // host-platform: Windows file locks
      if (!retry) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/**
 * Write the bytes of `source` (a readable stream, the request) to `target`:
 * into a temp file beside it first, renamed into place once all bytes are in,
 * so an abort or an error leaves no half-written file. Past `maxBytes` the
 * write stops with 413. The temp file is removed on every failure. A
 * replaced file's mode (its x bits) passes to the new one.
 */
export async function writeUploadedFile(source, target, {
  overwrite = false,
  maxBytes,
  fs = fsDefault,
  path = pathDefault,
  platform = process.platform,
  renameRetryDelaysMs = RENAME_RETRY_DELAYS_MS,
} = {}) {
  sweepStaleUploadTemps(path.dirname(target), { fs, path });
  const temp = path.join(path.dirname(target), `${UPLOAD_TEMP_PREFIX}${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}${UPLOAD_TEMP_SUFFIX}`);
  let size = 0;
  let tooLarge = false;
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(temp, { flags: 'wx' });
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        source.unpipe?.(out);
        out.destroy();
        // Wait for the handle to close (it may still be opening) before the
        // caller removes the file.
        if (out.closed) reject(error);
        else out.once('close', () => reject(error));
      };
      source.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          tooLarge = true;
          source.pause?.();
          fail(Object.assign(new Error('The file is too large'), { statusCode: 413 }));
        }
      });
      source.on('error', fail);
      source.on('aborted', () => fail(new Error('The upload was cut off')));
      source.on('close', () => { if (!source.readableEnded) fail(new Error('The upload was cut off')); });
      out.on('error', fail);
      out.on('finish', () => {
        if (settled) return;
        settled = true;
        out.once('close', resolve);
      });
      source.pipe(out);
    });
    // Checked again at the end: something may have appeared meanwhile.
    const check = checkUploadTarget(target, { overwrite, fs, path });
    if (!check.ok) {
      fs.rmSync(temp, { force: true });
      return check;
    }
    const replaced = lstatOrNull(fs, target);
    if (replaced?.isFile()) {
      try { fs.chmodSync(temp, replaced.mode & 0o7777); } catch {}
    }
    await renameIntoPlace(fs, temp, target, platform, renameRetryDelaysMs);
    return { ok: true, size };
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    if (tooLarge) return { error: 'The file is too large', statusCode: 413 };
    if (error?.statusCode) return { error: error.message, statusCode: error.statusCode };
    return failure(error, 'Failed to save the file', error?.code ? 500 : 400);
  }
}

/**
 * What a delete of `target` would remove: `{ kind, files, dirs, capped }`.
 * `dirs` excludes the target itself. The walk stops once `files + dirs`
 * reaches `cap`, so a huge tree answers quickly with `capped: true`. Links
 * inside count as files and are not followed.
 */
export function countEntries(target, { fs = fsDefault, path = pathDefault, cap = DEFAULT_COUNT_CAP } = {}) {
  let stat = null;
  try {
    stat = lstatOrNull(fs, target);
  } catch (error) {
    return failure(error, 'Failed to read the entry');
  }
  if (!stat) return { error: 'Not found', statusCode: 404 };
  if (stat.isSymbolicLink()) return { error: 'Links cannot be changed here', statusCode: 409 };
  if (!stat.isDirectory()) return { ok: true, kind: 'file', files: 0, dirs: 0, capped: false };

  let files = 0;
  let dirs = 0;
  let capped = false;
  const stack = [target];
  while (stack.length && !capped) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // an unreadable branch is still removed by rm; it just stays uncounted
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        dirs += 1;
        stack.push(path.join(dir, entry.name));
      } else {
        files += 1;
      }
      if (files + dirs >= cap) {
        capped = true;
        break;
      }
    }
  }
  return { ok: true, kind: 'dir', files, dirs, capped };
}

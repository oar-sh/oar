'use strict';

// The browser's images as files on the relay whose agent asked for them: a
// browser op's result with `image: { data (base64), mime, width, height }`
// is written to
//   <data dir>/browser-screenshots/<conversation id, first 8>/<iso time>-<op>-<rand>.<png|jpg|webp>
// (mode 0600, written to a temp file and renamed), and the answer carries
// `image: { path, width, height, mime, bytes }` instead of the data, so the
// agent's markdown image embed shows it. The folder is pruned on every write
// and at boot: files older than 14 days, then the oldest first while all of
// them together are past 1 GB. A file just written stays until its answer has
// gone out, even one past 1 GB on its own.

import crypto from 'node:crypto';
import fsDefault from 'node:fs';
import path from 'node:path';

export const BROWSER_SCREENSHOTS_DIR_NAME = 'browser-screenshots';
export const BROWSER_SCREENSHOT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const BROWSER_SCREENSHOT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

const EXTENSIONS = Object.freeze({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' });
const OP_NAME_MAX = 20;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** Whether the bytes start as the named image type does. */
function looksLike(mime, bytes) {
  if (mime === 'image/png') return bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === 'image/jpeg') return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === 'image/webp') return bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP';
  return false;
}

function dimension(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

/** Whether a result carries an image to store: `{ image: { data, mime } }`. */
export function hasBrowserImage(result) {
  return !!result && typeof result === 'object' && !Array.isArray(result)
    && !!result.image && typeof result.image === 'object' && typeof result.image.data === 'string';
}

/**
 * `dataDir` is the relay's data folder ('' = none: nothing is stored, the
 * answer says so). `now()` and `randomId()` are for tests.
 */
export function createBrowserScreenshotStore({
  dataDir = '',
  fs = fsDefault,
  now = () => Date.now(),
  randomId = () => crypto.randomBytes(4).toString('hex'),
  maxAgeMs = BROWSER_SCREENSHOT_MAX_AGE_MS,
  maxTotalBytes = BROWSER_SCREENSHOT_MAX_TOTAL_BYTES,
  logger = console,
} = {}) {
  const root = text(dataDir) ? path.join(dataDir, BROWSER_SCREENSHOTS_DIR_NAME) : '';
  let pruning = Promise.resolve();
  // Files written whose answer has not gone out yet: no prune removes them.
  const fresh = new Set();

  async function listFiles() {
    const files = [];
    let folders = [];
    try {
      folders = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      return files;
    }
    for (const folder of folders) {
      if (!folder.isDirectory()) continue;
      const dir = path.join(root, folder.name);
      let entries = [];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const file = path.join(dir, entry.name);
        try {
          const stat = await fs.promises.stat(file);
          files.push({ file, dir, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch {}
      }
    }
    return files;
  }

  async function removeFile(entry) {
    try {
      await fs.promises.unlink(entry.file);
      return true;
    } catch {
      return false;
    }
  }

  async function pruneOnce() {
    if (!root) return { removed: 0, kept: 0, bytes: 0 };
    const files = await listFiles();
    const cutoff = now() - maxAgeMs;
    let removed = 0;
    const kept = [];
    for (const entry of files) {
      if (entry.mtimeMs < cutoff && !fresh.has(entry.file)) {
        if (await removeFile(entry)) removed += 1;
      } else {
        kept.push(entry);
      }
    }
    kept.sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file));
    let total = kept.reduce((sum, entry) => sum + entry.size, 0);
    for (let index = 0; total > maxTotalBytes && index < kept.length;) {
      if (fresh.has(kept[index].file)) {
        index += 1;
        continue;
      }
      const [oldest] = kept.splice(index, 1);
      if (await removeFile(oldest)) removed += 1;
      total -= oldest.size;
    }
    // Folders left empty go too.
    for (const dir of new Set(files.map((entry) => entry.dir))) {
      try {
        await fs.promises.rmdir(dir);
      } catch {}
    }
    if (removed) {
      try {
        logger?.log?.(`[browser-link] screenshots pruned: ${removed} removed, ${kept.length} kept (${total} bytes)`);
      } catch {}
    }
    return { removed, kept: kept.length, bytes: total };
  }

  /** One prune at a time; a call while one runs waits for it and runs again. */
  function prune() {
    const next = pruning.then(pruneOnce);
    pruning = next.catch(() => {});
    return next;
  }

  /**
   * The result with its image written to a file: `image: { path, width,
   * height, mime, bytes }`. A result without an image comes back as it is.
   * An image that cannot be stored loses its data and says why
   * (`image.error`); the rest of the result stays.
   */
  async function store(result, { conversationId, op }) {
    if (!hasBrowserImage(result)) return result;
    const { data, ...meta } = result.image;
    const mime = text(meta.mime).toLowerCase();
    const width = dimension(meta.width);
    const height = dimension(meta.height);
    const fail = (error) => ({ ...result, image: { mime: mime || null, width, height, bytes: 0, error } });
    if (!root) return fail('This relay has no data folder to store the image in.');
    const extension = EXTENSIONS[mime];
    if (!extension) return fail(`The image is ${mime || 'of no type'}, not PNG, JPEG or WebP; it was not stored.`);
    const bytes = Buffer.from(data, 'base64');
    if (!looksLike(mime, bytes)) return fail(`The image data is not a ${extension.toUpperCase()} image; it was not stored.`);
    const folder = path.join(root, (text(conversationId).replace(/[^A-Za-z0-9_-]/g, '') || 'unknown').slice(0, 8));
    const stamp = new Date(now()).toISOString().replace(/:/g, '-');
    const opName = (text(op).replace(/[^a-z0-9_-]/gi, '') || 'image').slice(0, OP_NAME_MAX);
    const file = path.join(folder, `${stamp}-${opName}-${randomId()}.${extension}`);
    const temp = `${file}.tmp`;
    try {
      await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
      await fs.promises.chmod(temp, 0o600);
      await fs.promises.rename(temp, file);
    } catch (error) {
      try {
        await fs.promises.unlink(temp);
      } catch {}
      try {
        logger?.warn?.(`[browser-link] screenshot not stored: ${text(error?.code || error?.message || String(error)).slice(0, 120)}`);
      } catch {}
      return fail('The image could not be written on this relay; see its server log.');
    }
    fresh.add(file);
    try {
      await prune();
    } catch {
    } finally {
      fresh.delete(file);
    }
    return { ...result, image: { path: file, width, height, mime, bytes: bytes.length } };
  }

  return { root, store, prune };
}

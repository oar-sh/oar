'use strict';

// A file a pipeline step handed on, for the person looking at the run (S6.1):
//
//   GET /api/pipelines/runs/:runId/files/:fileId
//
// streams the registered file (pipeline-files.mjs): inline only a PNG, JPEG,
// WebP or GIF image as its own first bytes name it, anything else as an
// octet-stream attachment (nosniff either way); the recorded media type is
// never sent. This relay's user only: an agent token, and another relay's request,
// are refused. A file of another run, or none, is 404; one whose hash is
// still being read is 409 (PIPELINE_FILE_HASHING); one changed or removed
// since it was handed on is 410 (PIPELINE_FILE_GONE); a folder is 400
// (PIPELINE_FILE_FOLDER). The answer is never cached.

import fs from 'node:fs';
import path from 'node:path';

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';

export const PIPELINE_FILE_ROUTE_PATH = '/api/pipelines/runs/:runId/files/:fileId';
export const PIPELINE_FILE_CODES = Object.freeze({
  hashing: 'PIPELINE_FILE_HASHING',
  gone: 'PIPELINE_FILE_GONE',
  folder: 'PIPELINE_FILE_FOLDER',
});

const FAILS = Object.freeze({
  forbidden: [403, 'Pipeline files are shown to this relay\'s user here.', REMOTE_RELAY_ERROR_CODES.forbidden],
  unknown: [404, 'This run has no such file.', REMOTE_RELAY_ERROR_CODES.notFound],
  hashing: [409, 'The file is still being checked; try again shortly.', PIPELINE_FILE_CODES.hashing],
  gone: [410, 'The file changed or was removed after the step handed it on.', PIPELINE_FILE_CODES.gone],
  folder: [400, 'A folder is not shown as a file.', PIPELINE_FILE_CODES.folder],
});

/** A filename for Content-Disposition: printable ASCII, no quotes or separators. */
const dispositionName = (filePath) => path.basename(filePath).replace(/[^\x20-\x7e]|["\\/;]/g, '_') || 'file';

/**
 * The image type a browser may show inline, read from the file's own first
 * bytes (PNG, JPEG, WebP, GIF), else null. A recorded media type (a paired
 * relay names it for a copy) is never trusted for this.
 */
export function inlineImageType(head) {
  const bytes = Buffer.isBuffer(head) ? head : Buffer.alloc(0);
  const starts = (sig, at = 0) => bytes.length >= at + sig.length && bytes.subarray(at, at + sig.length).equals(Buffer.from(sig));
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts(Buffer.from('RIFF', 'latin1')) && starts(Buffer.from('WEBP', 'latin1'), 8)) return 'image/webp';
  if (starts(Buffer.from('GIF87a', 'latin1')) || starts(Buffer.from('GIF89a', 'latin1'))) return 'image/gif';
  return null;
}

/**
 * @param {object} app      express app (or a test double)
 * @param {object} options
 * @param {Function} options.auth
 * @param {Function} options.files   () => the file registry (createPipelineFiles), made on first use
 * @param {object} [options.remoteRelayInbound]
 */
export function registerPipelineFileRoutes(app, { auth, files, remoteRelayInbound = null, logger = console } = {}) {
  app.get(PIPELINE_FILE_ROUTE_PATH, auth, (req, res) => {
    const fail = (kind) => {
      const [status, error, code] = FAILS[kind];
      res.set('Cache-Control', 'no-store');
      return res.status(status).json({ ok: false, error, code });
    };
    if (notPerson(req, readRemoteRelayRequest(req, remoteRelayInbound || {}))) return fail('forbidden');
    let found;
    try {
      found = files().fileForUse(req.params.fileId);
    } catch (error) {
      try {
        logger?.warn?.(`[pipelines] reading a file failed: ${String(error?.code || error?.name || 'error')}`);
      } catch {}
      return res.status(500).json({ ok: false, error: 'The file could not be read on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
    }
    // A file of the run's call tree only (the same root run): another tree's file is not told apart from none.
    const { row } = found;
    if (!row || !files().sameRoot(row.run_id, req.params.runId)) return fail('unknown');
    if (!found.ok) return fail(found.code);
    if (row.kind === 'folder') return fail('folder');

    // The file opened is the file registered: same size and mtime, read from the open handle.
    let fd;
    let inline = null;
    try {
      fd = fs.openSync(row.path, 'r');
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size !== row.bytes || Math.trunc(stat.mtimeMs) !== row.mtime_ms) {
        fs.closeSync(fd);
        files().fileForUse(row.id);
        return fail('gone');
      }
      const head = Buffer.alloc(16);
      inline = inlineImageType(head.subarray(0, fs.readSync(fd, head, 0, head.length, 0)));
    } catch {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      return fail('gone');
    }
    // Shown inline only as an image its own bytes name; anything else is a download.
    // No recorded value but the hex hash reaches a header; a throw still closes the handle.
    try {
      res.set({
        'Content-Type': inline || 'application/octet-stream',
        'Content-Length': String(row.bytes),
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${dispositionName(row.path)}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        ...(/^[0-9a-f]{64}$/.test(String(row.sha256 || '')) ? { ETag: `"${row.sha256}"` } : {}),
      });
    } catch {
      try { fs.closeSync(fd); } catch {}
      return fail('gone');
    }
    const stream = fs.createReadStream(row.path, { fd, start: 0, autoClose: true });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
}
